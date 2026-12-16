import SwiftUI

/// The strip under a chat's header while voice is on: what the host is doing
/// with the turn, the mic level, what it heard, and any error.
struct LucaChatVoiceBar: View {
    @ObservedObject var model: WorkbenchChatContent
    @ObservedObject var socket: VoiceSocket
    @ObservedObject var audio: VoiceCoordinator

    private var p: KitPalette { Theme.palette }

    static func label(_ state: VoiceState, connected: Bool) -> String {
        guard connected else { return "connecting" }
        switch state {
        case .idle: return "starting"
        case .listening: return "listening"
        case .transcribing: return "hearing you"
        case .thinking: return "thinking"
        case .speaking: return "speaking"
        case .error: return "voice failed"
        }
    }

    private var tone: Color {
        switch socket.state {
        case .speaking: return WorkbenchStyle.roleColor("assistant")
        case .transcribing, .thinking: return p.info.color
        case .error: return p.bad.color
        default: return socket.isActive ? p.good.color : p.textFaint.color
        }
    }

    var body: some View {
        HStack(alignment: .center, spacing: KitTokens.Space.s4) {
            Image(systemName: socket.state == .speaking ? "speaker.wave.2.fill" : "mic.fill")
                .foregroundStyle(tone)
            Text(Self.label(socket.state, connected: socket.isActive))
                .font(WorkbenchStyle.caption())
                .foregroundStyle(tone)
            level
            if let error = socket.lastError ?? audio.lastError {
                Text(error)
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.bad.color)
                    .lineLimit(2)
                    .textSelection(.enabled)
            } else if !socket.lastTranscript.isEmpty {
                Text("“\(socket.lastTranscript)”")
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.textMuted.color)
                    .lineLimit(1)
                    .truncationMode(.head)
                if let did = socket.lastCommand {
                    Text(did)
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                        .foregroundStyle(p.good.color)
                        .lineLimit(1)
                        .help("A spoken command. It ran without the model and is not in the chat.")
                }
            }
            Spacer(minLength: KitTokens.Space.s4)
            if !audio.bargeInEnabled {
                Text("talk over it: off")
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.textFaint.color)
                    .help("Speakers would hear themselves. With headphones, or bargeIn: on in settings.yml, talking stops the reply.")
            }
            if socket.state == .speaking {
                Button { VoiceCoordinator.shared.interrupt() } label: {
                    Image(systemName: "stop.circle").foregroundStyle(p.bad.color)
                }
                .buttonStyle(.plain)
                .help("Stop the spoken reply")
                BoundKey(action: "lucaChat.voiceInterrupt", tint: p.bad.color, withKeysView: true)
            }
            Button { model.voiceOff() } label: {
                Text("voice off").font(WorkbenchStyle.caption()).foregroundStyle(p.accent.color)
            }
            .buttonStyle(.plain)
            BoundKey(action: "lucaChat.voice", tint: p.accent.color, withKeysView: true)
        }
        .padding(.horizontal, KitTokens.Space.s7)
        .padding(.vertical, KitTokens.Space.s3)
        .background(tone.opacity(0.06))
        .overlay(alignment: .bottom) { Rectangle().fill(p.border.color).frame(height: 1) }
        .onChange(of: audio.activeSocket === socket) { _, mine in
            if !mine { model.voiceLost() }
        }
    }

    /// The mic level, so it is plain the app hears you.
    private var level: some View {
        ZStack(alignment: .leading) {
            Capsule().fill(p.border.color).frame(width: 48, height: 4)
            Capsule().fill(tone).frame(width: max(2, 48 * audio.inputLevel), height: 4)
        }
    }
}
