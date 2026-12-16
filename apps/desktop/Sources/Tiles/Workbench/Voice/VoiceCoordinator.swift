import Foundation
@preconcurrency import AVFoundation
import CoreAudio

// Ported from the agentic-loop presenter app's VoiceCoordinator. The audio
// work (capture, voice activity, playback) is the same; it drives a
// VoiceSocket on the workbench host instead of a ChatSocket.

/// True for output devices that keep the speaker out of the mic (headphones),
/// where talking over a reply can safely interrupt it.
func voiceBargeInDefault(deviceName: String) -> Bool {
    let name = deviceName.lowercased()
    return ["headphone", "headset", "airpod", "earbud", "earphone", "buds",
            "quietcomfort", "beats", "momentum", "freebuds", "wh-", "wf-"].contains { name.contains($0) }
}

private func defaultOutputDeviceName() -> String {
    var deviceID = AudioDeviceID(kAudioObjectUnknown)
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceID) == noErr else { return "" }
    var nameAddress = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var name: Unmanaged<CFString>?
    var nameSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(deviceID, &nameAddress, 0, nil, &nameSize, &name) == noErr else { return "" }
    return (name?.takeUnretainedValue() as String?) ?? ""
}

/// A slow average of the room's level, fed only frames that are not speech.
struct VoiceActivityNoiseEstimator {
    private(set) var value: Double = 0

    mutating func observe(rms: Double, speechFloor: Double) {
        // Never learn obvious speech as noise. A user who talks before any
        // silence was heard would otherwise push the onset threshold above
        // their own voice for the whole session.
        guard rms < speechFloor else { return }
        value = value == 0 ? rms : (value * 0.95) + (rms * 0.05)
    }

    mutating func reset() { value = 0 }
}

func voiceActivityOnsetThreshold(noiseFloor: Double) -> Double {
    min(340, max(260, noiseFloor * 1.6))
}

func voiceActivityReleaseThreshold(onsetThreshold: Double) -> Double {
    max(240, onsetThreshold * 0.85)
}

/// Tells the host when the user goes quiet and when they talk again, long
/// before the utterance ends. The host uses it to run a spoken command
/// without waiting for the full silence.
struct VoicePauseDetector {
    enum Change { case paused, resumed }

    /// A gap between words is shorter than this. The host waits longer still
    /// before it acts.
    static let quietSeconds: Double = 0.1
    private(set) var isPaused = false

    /// `silentSeconds` is how long the mic has been quiet, 0 while the user talks.
    mutating func observe(silentSeconds: Double) -> Change? {
        if silentSeconds == 0 {
            guard isPaused else { return nil }
            isPaused = false
            return .resumed
        }
        guard !isPaused, silentSeconds >= Self.quietSeconds else { return nil }
        isPaused = true
        return .paused
    }

    mutating func reset() { isPaused = false }
}

/// Decides when the user started to talk, and keeps the sound from before that
/// moment so the first word is not lost.
///
/// The mic hands over pieces of any length (about 20 ms on some devices, 100 ms
/// on others). Loudness is judged over `frameSeconds` of sound, and the sound is
/// kept by time, so the piece size changes nothing. Judged piece by piece, a
/// short gap inside "scroll down" restarted the count and the host heard "down".
struct VoiceOnsetDetector {
    static let frameSeconds: Double = 0.1
    static let onsetSeconds: Double = 0.28
    /// The onset itself, and time for a soft first word before it.
    static let keptSeconds: Double = 0.8

    private var kept: [(chunk: Data, seconds: Double)] = []
    private var energy: Double = 0
    private var frame: Double = 0
    private var loudSeconds: Double = 0

    /// True once the user has been louder than `threshold` for long enough.
    mutating func observe(chunk: Data, rms: Double, seconds: Double, threshold: Double) -> Bool {
        kept.append((chunk, seconds))
        var total = kept.reduce(0) { $0 + $1.seconds }
        while let first = kept.first, total - first.seconds >= Self.keptSeconds {
            total -= first.seconds
            kept.removeFirst()
        }
        energy += rms * rms * seconds
        frame += seconds
        // A little slack: pieces rarely add up to the frame exactly.
        if frame >= Self.frameSeconds * 0.95 {
            loudSeconds = (energy / frame).squareRoot() >= threshold ? loudSeconds + frame : 0
            energy = 0
            frame = 0
        }
        return loudSeconds >= Self.onsetSeconds
    }

    /// The kept sound, oldest first. Starts over.
    mutating func take() -> [Data] {
        let chunks = kept.map(\.chunk)
        reset()
        return chunks
    }

    mutating func reset() { self = VoiceOnsetDetector() }
}

/// The one microphone and speaker for voice, shared by every chat tile. One
/// chat talks at a time; starting voice on another stops the first.
@MainActor
final class VoiceCoordinator: ObservableObject, VoiceSocketDelegate {
    static let shared = VoiceCoordinator()

    @Published private(set) var activeSocket: VoiceSocket?
    @Published private(set) var isStarting = false
    @Published private(set) var lastError: String?
    @Published private(set) var inputLevel: Double = 0
    @Published private(set) var bargeInEnabled = false

    private let engine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private var playbackFormat: AVAudioFormat?
    private var playbackTurnId: UUID?
    private var playbackEndedTurnId: UUID?
    private var pendingPlaybackBuffers = 0

    /// Written while no tap is installed; read on the tap's thread.
    private nonisolated(unsafe) var converter: AVAudioConverter?
    /// `engine.inputNode` is made on first touch; on a Mac with no input
    /// device touching it at teardown crashed in CoreAudio.
    private var inputNodeTouched = false
    private var bargeInSetting: VoiceSettings.BargeIn = .auto

    private let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(voiceInputSampleRate), channels: 1, interleaved: true)!
    /// The player must reach the mixer before `engine.start()`: a node
    /// connected on a running engine stays disconnected and `play()` throws.
    /// 24 kHz is what most TTS servers speak, so it rarely reconnects.
    private let bootPlaybackFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!

    private var vadSpeaking = false
    private var vadSilentSeconds: Double = 0
    private var vadTurnId: UUID?
    private var vadOnset = VoiceOnsetDetector()
    private var vadNoise = VoiceActivityNoiseEstimator()
    private var vadPause = VoicePauseDetector()
    private let minimumVADThreshold: Double = 260
    private let vadHangoverSeconds: Double = 0.9

    private init() {
        engine.attach(playerNode)
    }

    func isActive(_ socket: VoiceSocket) -> Bool { activeSocket === socket }

    /// Turn voice on for this chat's socket. The socket must not be started yet.
    func start(_ socket: VoiceSocket, client: WorkbenchClient) async {
        if let activeSocket, activeSocket !== socket { stop() }
        guard activeSocket == nil, !isStarting else { return }
        isStarting = true
        lastError = nil
        defer { isStarting = false }

        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            lastError = "Luca Desktop may not use the microphone. Allow it in System Settings → Privacy & Security → Microphone."
            return
        }
        // A Mac with no microphone still hands back an input node with a
        // made-up format, and tapping it crashes. Refuse first.
        guard AVCaptureDevice.default(for: .audio) != nil else {
            lastError = "No microphone found"
            return
        }
        let settings = VoiceSettings.load()
        bargeInSetting = settings.bargeIn
        refreshBargeIn()
        do {
            try configureCapture()
            try engine.start()
        } catch {
            lastError = "Audio engine failed: \(error.localizedDescription)"
            teardownAudio()
            return
        }
        activeSocket = socket
        socket.delegate = self
        socket.start(client: client, settings: settings)
        AppLogger.info("voice: on for \(socket.assistant) \(socket.conversationId), barge-in \(bargeInEnabled)")
    }

    func stop() {
        activeSocket?.stop()
        activeSocket?.delegate = nil
        activeSocket = nil
        teardownAudio()
        inputLevel = 0
    }

    func stop(ifUsing socket: VoiceSocket) {
        if activeSocket === socket { stop() }
    }

    /// Stop the reply that is playing and tell the host.
    func interrupt() {
        resetPlayback()
        activeSocket?.interrupt()
    }

    private func refreshBargeIn() {
        switch bargeInSetting {
        case .on: bargeInEnabled = true
        case .off: bargeInEnabled = false
        case .auto: bargeInEnabled = voiceBargeInDefault(deviceName: defaultOutputDeviceName())
        }
    }

    // MARK: Capture and voice activity

    private func configureCapture() throws {
        let input = engine.inputNode
        inputNodeTouched = true
        // The voice-processing I/O unit can swap the built-in mic for a
        // 9-channel stream of silence, so this taps the hardware input as is
        // and leans on a stricter onset threshold while a reply plays.
        let hardwareFormat = input.outputFormat(forBus: 0)
        guard let audioConverter = AVAudioConverter(from: hardwareFormat, to: targetFormat) else {
            throw NSError(domain: "Voice", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot convert \(Int(hardwareFormat.sampleRate)) Hz input to 16 kHz"])
        }
        // An aggregate input can have more channels than the mic; the
        // default remap may pick a silent one. Downmix keeps the signal.
        audioConverter.downmix = true
        converter = audioConverter
        vadSpeaking = false
        vadSilentSeconds = 0
        vadOnset.reset()
        vadTurnId = nil
        vadNoise.reset()
        vadPause.reset()
        input.installTap(onBus: 0, bufferSize: 1024, format: hardwareFormat) { [weak self] buffer, _ in
            self?.handleCapturedBuffer(buffer)
        }
        engine.connect(playerNode, to: engine.mainMixerNode, format: bootPlaybackFormat)
        playbackFormat = bootPlaybackFormat
    }

    /// The audio thread: convert, measure, hop to main.
    private nonisolated func handleCapturedBuffer(_ buffer: AVAudioPCMBuffer) {
        guard let chunk = convertToPCM16(buffer) else { return }
        let seconds = Double(chunk.count / 2) / Double(voiceInputSampleRate)
        let rms = pcm16RMS(chunk)
        Task { @MainActor [weak self] in self?.processVAD(chunk: chunk, rms: rms, seconds: seconds) }
    }

    private func processVAD(chunk: Data, rms: Double, seconds: Double) {
        guard let socket = activeSocket, socket.isActive else { return }
        let speaking = socket.state == .speaking
        let adaptive = voiceActivityOnsetThreshold(noiseFloor: vadNoise.value)
        // The speaker leaks into the mic: while a reply plays, only a much
        // louder voice counts as the user.
        let onset = speaking ? adaptive * 3.5 : adaptive
        let release = voiceActivityReleaseThreshold(onsetThreshold: adaptive)
        inputLevel = min(1, rms / 600)

        if speaking && !bargeInEnabled {
            vadOnset.reset()
            return
        }

        if vadSpeaking, let turnId = vadTurnId {
            socket.sendAudio(chunk, turnId: turnId)
            if rms < release {
                vadSilentSeconds += seconds
                if vadSilentSeconds >= vadHangoverSeconds {
                    vadSpeaking = false
                    vadSilentSeconds = 0
                    vadTurnId = nil
                    socket.endInput(turnId: turnId)
                }
            } else {
                vadSilentSeconds = 0
            }
            guard vadSpeaking else { return }
            switch vadPause.observe(silentSeconds: vadSilentSeconds) {
            case .paused: socket.pauseInput(turnId: turnId)
            case .resumed: socket.resumeInput(turnId: turnId)
            case nil: break
            }
        } else {
            vadNoise.observe(rms: rms, speechFloor: minimumVADThreshold)
            guard vadOnset.observe(chunk: chunk, rms: rms, seconds: seconds, threshold: onset) else { return }
            // Barge-in is device first: silence the speaker before the host
            // hears about it.
            if speaking { resetPlayback() }
            guard let turnId = socket.beginInput() else { return }
            vadSpeaking = true
            vadSilentSeconds = 0
            vadPause.reset()
            vadTurnId = turnId
            for buffered in vadOnset.take() { socket.sendAudio(buffered, turnId: turnId) }
        }
    }

    private nonisolated func convertToPCM16(_ buffer: AVAudioPCMBuffer) -> Data? {
        guard let converter else { return nil }
        let ratio = Double(voiceInputSampleRate) / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return nil }
        var provided = false
        var error: NSError?
        converter.convert(to: output, error: &error) { _, status in
            if provided { status.pointee = .noDataNow; return nil }
            provided = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, output.frameLength > 0, let channel = output.int16ChannelData else { return nil }
        return Data(bytes: channel[0], count: Int(output.frameLength) * 2)
    }

    private nonisolated func pcm16RMS(_ data: Data) -> Double {
        data.withUnsafeBytes { raw in
            let samples = raw.bindMemory(to: Int16.self)
            guard !samples.isEmpty else { return 0 }
            var sum: Double = 0
            for sample in samples { let v = Double(sample); sum += v * v }
            return (sum / Double(samples.count)).squareRoot()
        }
    }

    // MARK: VoiceSocketDelegate

    func voiceSocket(_ socket: VoiceSocket, didReceiveAudio pcm: Data, sampleRate: Int, turnId: UUID) {
        guard socket === activeSocket, engine.isRunning else { return }
        play(pcm, sampleRate: sampleRate, turnId: turnId)
    }

    func voiceSocket(_ socket: VoiceSocket, didEndAudio turnId: UUID) {
        guard socket === activeSocket, playbackTurnId == turnId else { return }
        playbackEndedTurnId = turnId
        completePlaybackIfReady()
    }

    func voiceSocket(_ socket: VoiceSocket, didInterrupt turnId: UUID) {
        guard socket === activeSocket else { return }
        resetPlayback()
    }

    /// The host ran the words as a command, so this utterance is over. What
    /// the user says next is a new one.
    func voiceSocket(_ socket: VoiceSocket, didTakeCommand turnId: UUID) {
        guard socket === activeSocket, vadTurnId == turnId else { return }
        vadSpeaking = false
        vadSilentSeconds = 0
        vadTurnId = nil
        vadPause.reset()
    }

    func voiceSocketClosed(_ socket: VoiceSocket) {
        guard socket === activeSocket else { return }
        lastError = socket.lastError
        stop()
    }

    // MARK: Playback

    private func play(_ pcm: Data, sampleRate: Int, turnId: UUID) {
        if playbackTurnId != turnId {
            refreshBargeIn()
            resetPlayback()
            playbackTurnId = turnId
        }
        if playbackFormat?.sampleRate != Double(sampleRate) {
            playerNode.stop()
            guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(sampleRate), channels: 1, interleaved: false) else { return }
            engine.disconnectNodeOutput(playerNode)
            engine.connect(playerNode, to: engine.mainMixerNode, format: format)
            playbackFormat = format
        }
        guard let format = playbackFormat else { return }
        let frames = AVAudioFrameCount(pcm.count / 2)
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames), let channel = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = frames
        pcm.withUnsafeBytes { raw in
            let samples = raw.bindMemory(to: Int16.self)
            for i in 0..<Int(frames) { channel[i] = Float(samples[i]) / 32_768 }
        }
        pendingPlaybackBuffers += 1
        playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.playbackTurnId == turnId else { return }
                self.pendingPlaybackBuffers = max(0, self.pendingPlaybackBuffers - 1)
                self.completePlaybackIfReady()
            }
        }
        if !playerNode.isPlaying { playerNode.play() }
    }

    private func completePlaybackIfReady() {
        guard pendingPlaybackBuffers == 0, let turnId = playbackTurnId, playbackEndedTurnId == turnId else { return }
        activeSocket?.playbackCompleted(turnId: turnId)
        playbackTurnId = nil
        playbackEndedTurnId = nil
    }

    private func resetPlayback() {
        playerNode.stop()
        pendingPlaybackBuffers = 0
        playbackTurnId = nil
        playbackEndedTurnId = nil
    }

    private func teardownAudio() {
        if vadSpeaking, let socket = activeSocket, let turnId = vadTurnId { socket.endInput(turnId: turnId) }
        if inputNodeTouched { engine.inputNode.removeTap(onBus: 0) }
        resetPlayback()
        engine.stop()
        converter = nil
        playbackFormat = nil
        vadOnset.reset()
        vadSpeaking = false
        vadTurnId = nil
        vadNoise.reset()
    }
}
