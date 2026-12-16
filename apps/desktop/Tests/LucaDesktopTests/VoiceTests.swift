import XCTest
@testable import LucaDesktop

/// Voice chat: the wire format, the settings, and the voice-activity rules.
final class VoiceTests: XCTestCase {
    /// Bytes from the TypeScript side (`encodeVoiceFrame` in src/voice/protocol.ts)
    /// for the same frame, so the two cannot drift.
    private let tsFrameHex = "010200112233445566778899aabbccddeeffc05d000001000100ff7f"
    private let turnId = UUID(uuidString: "00112233-4455-6677-8899-AABBCCDDEEFF")!

    private func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

    func testFrameMatchesTheTypeScriptEncoding() throws {
        let frame = VoiceFrame(kind: .outputPCM, turnId: turnId, sampleRate: 24_000, flags: 1, pcm: Data([1, 0, 255, 127]))
        XCTAssertEqual(hex(try encodeVoiceFrame(frame)), tsFrameHex)
    }

    func testFrameRoundTripsAndReadsSlices() throws {
        let frame = VoiceFrame(kind: .inputPCM, turnId: turnId, sampleRate: 16_000, flags: 0, pcm: Data([9, 0, 8, 0]))
        let bytes = Data([0xAA]) + (try encodeVoiceFrame(frame))
        // A slice whose startIndex is not 0, as Data from a socket can be.
        XCTAssertEqual(try decodeVoiceFrame(bytes.dropFirst()), frame)
        XCTAssertEqual(turnId.voiceId, "00112233-4455-6677-8899-aabbccddeeff")
    }

    func testFrameRefusesBadInput() {
        XCTAssertThrowsError(try decodeVoiceFrame(Data([1, 2, 3])))
        XCTAssertThrowsError(try encodeVoiceFrame(VoiceFrame(kind: .inputPCM, turnId: turnId, sampleRate: 16_000, flags: 0, pcm: Data([1]))))
        var bytes = try! encodeVoiceFrame(VoiceFrame(kind: .inputPCM, turnId: turnId, sampleRate: 16_000, flags: 0, pcm: Data()))
        bytes[0] = 9
        XCTAssertThrowsError(try decodeVoiceFrame(bytes)) { XCTAssertEqual($0 as? VoiceProtocolError, .unsupportedVersion(9)) }
    }

    func testSettingsReadTheVoiceSection() {
        let yaml = """
        hostCommand: [bun, x.ts, workbench]
        voice:
          stt: whisper-cli:base.en
          tts: kokoro
          voice: af_heart
          bargeIn: on
        """
        let s = VoiceSettings.parse(yaml)
        XCTAssertEqual(s.stt, "whisper-cli:base.en")
        XCTAssertEqual(s.tts, "kokoro")
        XCTAssertEqual(s.bargeIn, .on)
        let query = s.queryItems(assistant: "lucaArchitect", conversationId: "desk-1")
        XCTAssertEqual(query.map(\.name), ["assistant", "conversationId", "stt", "tts", "voice"])
    }

    func testSettingsDefaultWhenMissingOrBroken() {
        XCTAssertEqual(VoiceSettings.parse(nil), VoiceSettings())
        XCTAssertEqual(VoiceSettings.parse("voice: [nope"), VoiceSettings())
        XCTAssertEqual(VoiceSettings.parse("voice:\n  bargeIn: off").bargeIn, .off)
        XCTAssertEqual(VoiceSettings.parse("voice:\n  bargeIn: auto").bargeIn, .auto)
    }

    func testBargeInIsOnForHeadphonesOnly() {
        XCTAssertTrue(voiceBargeInDefault(deviceName: "Jon's AirPods Pro"))
        XCTAssertTrue(voiceBargeInDefault(deviceName: "WH-1000XM5"))
        XCTAssertFalse(voiceBargeInDefault(deviceName: "MacBook Pro Speakers"))
    }

    func testVoiceActivityThresholds() {
        XCTAssertEqual(voiceActivityOnsetThreshold(noiseFloor: 0), 260)
        XCTAssertEqual(voiceActivityOnsetThreshold(noiseFloor: 1000), 340)
        XCTAssertEqual(voiceActivityReleaseThreshold(onsetThreshold: 300), 255)
        var noise = VoiceActivityNoiseEstimator()
        noise.observe(rms: 900, speechFloor: 260)
        XCTAssertEqual(noise.value, 0, "speech never teaches the noise floor")
        noise.observe(rms: 100, speechFloor: 260)
        XCTAssertEqual(noise.value, 100)
    }

    func testAPauseIsReportedOnceAndEndsWhenTheUserTalksAgain() {
        var pause = VoicePauseDetector()
        XCTAssertNil(pause.observe(silentSeconds: 0), "talking is not a change")
        XCTAssertNil(pause.observe(silentSeconds: 0.04), "a gap between words is not a pause")
        XCTAssertEqual(pause.observe(silentSeconds: 0.12), .paused)
        XCTAssertNil(pause.observe(silentSeconds: 0.5), "one pause, one message")
        XCTAssertEqual(pause.observe(silentSeconds: 0), .resumed)
        XCTAssertEqual(pause.observe(silentSeconds: 0.2), .paused)
        pause.reset()
        XCTAssertNil(pause.observe(silentSeconds: 0), "a new utterance starts clean")
    }

    func testChatVoiceKeysAndVerbAreDeclared() {
        let ids = Keymap.merged(defaults: DefaultKeymap.file, user: nil).bindings.map(\.action)
        XCTAssertTrue(ids.contains("lucaChat.voice"))
        XCTAssertTrue(ids.contains("lucaChat.voiceInterrupt"))
        XCTAssertNotNil(CommandCatalog.verb("talk", kind: "luca-chat"))
    }
}
