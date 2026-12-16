import Foundation
import Combine

/// What a `VoiceSocket` hands the audio side.
@MainActor
protocol VoiceSocketDelegate: AnyObject {
    func voiceSocket(_ socket: VoiceSocket, didReceiveAudio pcm: Data, sampleRate: Int, turnId: UUID)
    func voiceSocket(_ socket: VoiceSocket, didEndAudio turnId: UUID)
    func voiceSocket(_ socket: VoiceSocket, didInterrupt turnId: UUID)
    func voiceSocket(_ socket: VoiceSocket, didTakeCommand turnId: UUID)
    func voiceSocketClosed(_ socket: VoiceSocket)
}

/// One chat's `/voice` socket on the workbench host. It speaks the luca voice
/// protocol and keeps the turn state the host sends. The host decides the
/// state; this only mirrors it, plus the turn this side is recording.
@MainActor
final class VoiceSocket: ObservableObject {
    @Published private(set) var isActive = false
    @Published private(set) var state: VoiceState = .idle
    @Published private(set) var lastTranscript = ""
    /// What the last spoken command did, until the user talks again.
    @Published private(set) var lastCommand: String?
    @Published private(set) var lastError: String?
    @Published private(set) var turnId: UUID?

    let assistant: String
    let conversationId: String
    weak var delegate: VoiceSocketDelegate?

    private var task: URLSessionWebSocketTask?
    /// Frames handed to the socket and not yet sent. A slow link drops mic
    /// audio rather than letting it pile up behind the user.
    private var inFlight = 0
    private let maxInFlight = 50

    init(assistant: String, conversationId: String) {
        self.assistant = assistant
        self.conversationId = conversationId
    }

    func start(client: WorkbenchClient, settings: VoiceSettings) {
        guard task == nil else { return }
        lastError = nil
        let task = client.webSocket(path: "/voice", query: settings.queryItems(assistant: assistant, conversationId: conversationId))
        self.task = task
        task.resume()
        receive(task)
        send(json: ["type": "voice.session.start", "protocolVersion": voiceProtocolVersion])
    }

    func stop() {
        if task != nil { send(json: ["type": "voice.session.stop"]) }
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        isActive = false
        state = .idle
        turnId = nil
        inFlight = 0
    }

    /// A new utterance. A reply still playing is interrupted by the host.
    func beginInput() -> UUID? {
        guard isActive else { return nil }
        let id = UUID()
        turnId = id
        lastCommand = nil
        state = .listening
        send(json: ["type": "voice.input.started", "turnId": id.voiceId, "sampleRate": voiceInputSampleRate])
        return id
    }

    func sendAudio(_ pcm: Data, turnId id: UUID) {
        guard isActive, turnId == id, let task,
              let frame = try? encodeVoiceFrame(VoiceFrame(kind: .inputPCM, turnId: id, sampleRate: voiceInputSampleRate, flags: 0, pcm: pcm)) else { return }
        guard inFlight < maxInFlight else {
            lastError = "The link is slow; some microphone audio was dropped"
            return
        }
        inFlight += 1
        task.send(.data(frame)) { [weak self] _ in
            Task { @MainActor in self?.inFlight = max(0, (self?.inFlight ?? 1) - 1) }
        }
    }

    /// The user went quiet for a moment. The host may take the words as a command.
    func pauseInput(turnId id: UUID) {
        guard isActive, turnId == id else { return }
        send(json: ["type": "voice.input.paused", "turnId": id.voiceId])
    }

    func resumeInput(turnId id: UUID) {
        guard isActive, turnId == id else { return }
        send(json: ["type": "voice.input.resumed", "turnId": id.voiceId])
    }

    func endInput(turnId id: UUID) {
        guard isActive, turnId == id else { return }
        send(json: ["type": "voice.input.ended", "turnId": id.voiceId])
    }

    func interrupt() {
        guard let id = turnId else { return }
        send(json: ["type": "voice.turn.interrupt", "turnId": id.voiceId])
        turnId = nil
        state = .listening
    }

    func playbackCompleted(turnId id: UUID) {
        send(json: ["type": "voice.playback.completed", "turnId": id.voiceId])
    }

    // MARK: Wire

    private func send(json: [String: Any]) {
        guard let task, let data = try? JSONSerialization.data(withJSONObject: json), let text = String(data: data, encoding: .utf8) else { return }
        task.send(.string(text)) { _ in }
    }

    private nonisolated func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.task === task else { return }
                switch result {
                case .failure(let error):
                    self.closed(error.localizedDescription)
                case .success(.string(let text)):
                    self.take(text)
                    self.receive(task)
                case .success(.data(let data)):
                    self.takeAudio(data)
                    self.receive(task)
                @unknown default:
                    self.receive(task)
                }
            }
        }
    }

    private func closed(_ reason: String) {
        let wasActive = isActive
        task = nil
        isActive = false
        state = .idle
        turnId = nil
        if wasActive || lastError == nil { lastError = "Voice disconnected: \(reason)" }
        delegate?.voiceSocketClosed(self)
    }

    private func takeAudio(_ data: Data) {
        guard let frame = try? decodeVoiceFrame(data), frame.kind == .outputPCM, frame.turnId == turnId else { return }
        delegate?.voiceSocket(self, didReceiveAudio: frame.pcm, sampleRate: frame.sampleRate, turnId: frame.turnId)
    }

    private func take(_ text: String) {
        guard let data = text.data(using: .utf8),
              let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = message["type"] as? String else { return }
        let messageTurn = (message["turnId"] as? String).flatMap(UUID.init(uuidString:))
        switch type {
        case "voice.session.started":
            isActive = true
            lastError = nil
            applyState(message, turn: messageTurn)
        case "voice.sync", "voice.state":
            applyState(message, turn: messageTurn)
        case "voice.transcript":
            if messageTurn == turnId, let said = message["text"] as? String { lastTranscript = said }
        case "voice.command":
            guard let id = messageTurn, id == turnId else { break }
            let said = message["text"] as? String ?? ""
            switch message["status"] as? String {
            case "running": delegate?.voiceSocket(self, didTakeCommand: id)
            case "done": lastError = nil; lastCommand = said
            case "failed": lastError = said
            default: break
            }
        case "voice.audio.started":
            if messageTurn == turnId { state = .speaking }
        case "voice.audio.ended":
            if let id = messageTurn, id == turnId { delegate?.voiceSocket(self, didEndAudio: id) }
        case "voice.turn.interrupted":
            if let id = messageTurn {
                delegate?.voiceSocket(self, didInterrupt: id)
                if id == turnId { turnId = nil; state = .listening }
            }
        case "voice.error":
            lastError = (message["message"] as? String) ?? "Voice failed"
            AppLogger.error("voice: \(message["code"] as? String ?? "error"): \(lastError ?? "")")
        default:
            break
        }
    }

    /// The host's state, unless it is about an older turn than the one this
    /// side just started recording.
    private func applyState(_ message: [String: Any], turn: UUID?) {
        guard let raw = message["state"] as? String, let next = VoiceState(rawValue: raw) else { return }
        if let turn, let mine = turnId, turn != mine { return }
        // turnId is left alone: a "listening" from the last turn can arrive
        // after this side started recording the next one.
        state = next
    }
}
