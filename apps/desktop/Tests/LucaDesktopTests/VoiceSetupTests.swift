import XCTest
@testable import LucaDesktop

/// The voice setup tile. The JSON is what `GET /voice/setup` sent on a real
/// machine (`voiceProviders.setupView()`), cut down.
final class VoiceSetupTests: XCTestCase {
    private let json = """
    {"preferences":{},"active":{"stt":"whisper","tts":"kokoro","voice":null},"engines":[
      {"id":"whisper","kind":"stt","label":"Whisper server","engine":"openai-audio","where":"http://chief:8001","problem":"WHISPER_API_KEY is not set","status":"needs key","statusText":"WHISPER_API_KEY is not set","configured":true,"keyEnv":"WHISPER_API_KEY","guide":"whisper-server"},
      {"id":"kokoro","kind":"tts","label":"Kokoro server","engine":"openai-audio","where":"http://chief:8002","problem":null,"status":"ready","statusText":"at chief:8002","configured":true,"keyEnv":null,"guide":"kokoro"},
      {"id":"telnyx","kind":"stt","label":"Telnyx","engine":"telnyx","where":"https://api.telnyx.com","problem":"TELNYX_API_KEY is not set","status":"needs key","statusText":"TELNYX_API_KEY is not set","configured":false,"keyEnv":"TELNYX_API_KEY","guide":"telnyx"},
      {"id":"telnyx","kind":"tts","label":"Telnyx","engine":"telnyx","where":"https://api.telnyx.com","problem":"TELNYX_API_KEY is not set","status":"needs key","statusText":"TELNYX_API_KEY is not set","configured":false,"keyEnv":"TELNYX_API_KEY","guide":"telnyx"}],
     "guides":[
      {"id":"voicebox","kinds":["tts"],"label":"VoiceBox","summary":"A free app.","needs":"app","link":{"title":"Download VoiceBox","url":"https://voicebox.sh"},"ready":false},
      {"id":"whisper-cli","kinds":["stt"],"label":"whisper.cpp","summary":"On this Mac.","needs":"install","command":"brew install whisper-cpp","terminal":"whisper-cpp","link":{"title":"whisper.cpp","url":"https://github.com/ggml-org/whisper.cpp"},"ready":false}],
     "configFile":"~/.luca/model-providers.yml","preferencesFile":"~/.luca/store/voice.json"}
    """

    func testDecodesTheSetupView() throws {
        let v = try JSONDecoder().decode(WorkbenchVoiceSetup.self, from: Data(json.utf8))
        XCTAssertNil(v.active.voice)
        XCTAssertEqual(v.engines("stt").map(\.id), ["whisper", "telnyx"])
        XCTAssertEqual(v.engines("tts").map(\.key), ["tts:kokoro", "tts:telnyx"])
        XCTAssertEqual(v.guides[0].link.url, "https://voicebox.sh")
        XCTAssertNil(v.guides[0].terminal)
        XCTAssertEqual(v.guides[1].terminal, "whisper-cpp")
        XCTAssertEqual(VoiceSetupContent.label(v), "whisper · kokoro")
    }

    func testAChangeAnswerCarriesTheView() throws {
        let answer = try JSONDecoder().decode(WorkbenchVoiceChange.self, from: Data("{\"ok\":true,\"file\":\"~/.luca/model-providers.yml\",\"id\":\"elevenlabs\",\"view\":\(json)}".utf8))
        XCTAssertEqual(answer.id, "elevenlabs")
        let chosen = try JSONDecoder().decode(WorkbenchVoiceChange.self, from: Data("{\"ok\":true,\"preferences\":{\"tts\":\"kokoro\"},\"view\":\(json)}".utf8))
        XCTAssertNil(chosen.file)
    }

    func testVoicesMatchEveryWordOfTheFilterInLabelOrId() throws {
        let list = try JSONDecoder().decode(WorkbenchVoiceList.self, from: Data("""
        {"voices":[{"id":"AWS.Polly.Danielle-Neural","label":"Danielle (Neural) · aws · en-US"},
                   {"id":"AWS.Polly.Isabelle-Neural","label":"Isabelle (Neural) · aws · fr-BE"},
                   {"id":"af_bella","label":"af_bella"}]}
        """.utf8))
        XCTAssertNil(list.error)
        XCTAssertEqual(VoiceSetupContent.matching(list.voices, "").count, 3)
        XCTAssertEqual(VoiceSetupContent.matching(list.voices, "neural en-us").map(\.id), ["AWS.Polly.Danielle-Neural"])
        XCTAssertEqual(VoiceSetupContent.matching(list.voices, "BELLA").map(\.id), ["af_bella"])
        XCTAssertEqual(VoiceSetupContent.matching(list.voices, "polly isabelle").map(\.id), ["AWS.Polly.Isabelle-Neural"])
    }

    @MainActor func testTheInstallerIsAStartCommand() {
        XCTAssertNotNil(TerminalContent.startCommands["whisper-cpp"])
    }

    func testKeys() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        XCTAssertEqual(TileURI("luca://shop/voice")?.kindKey, "luca-voice")
        XCTAssertEqual(map.binding(for: "luca.voice")?.scope, .leader)
        for action in ["lucaVoice.tts", "lucaVoice.stt", "lucaVoice.voice", "lucaVoice.filter", "lucaVoice.play", "lucaVoice.key", "lucaVoice.add", "lucaVoice.remove", "lucaVoice.get", "lucaVoice.reload", "lucaVoice.restart"] {
            XCTAssertEqual(map.binding(for: action)?.kind, "luca-voice", action)
        }
    }
}
