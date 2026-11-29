import SwiftUI
import Combine

/// `luca://<project>/run/<runId>`: the output of a run the host already
/// started. A chat assistant's `startRun` opens it (a `run-open` frame) when
/// the human asked to see the command or it is long-running. The tile starts
/// nothing: it reads the run (`GET /runs/<id>`), follows its `run-output` and
/// `run-exit` frames, and asks the host to stop it (`Ctrl-c`). Closing the
/// tile leaves the run going; the assistant owns it.
@MainActor
final class RunContent: WorkbenchContent {
    static let kind = TileKind(id: "luca-run", label: "Run", glyph: "terminal") { uri, _ in
        RunContent(uri: uri)
    }

    nonisolated static func address(project: String, runId: String) -> TileURI {
        TileURI.luca(project: project, tool: "run", id: runId)
    }

    let runId: String
    @Published private(set) var transcript = RunTranscript()
    @Published private(set) var error: String?
    private var frameWatch: AnyCancellable?
    private var loadTask: Task<Void, Never>?

    init(uri: TileURI) {
        runId = uri.id ?? ""
        super.init(kindId: Self.kind.id, uri: uri, title: "run")
    }

    override func makeBody() -> AnyView { AnyView(RunView(model: self)) }

    override func hostChanged(_ client: WorkbenchClient?) {
        loadTask?.cancel()
        frameWatch = nil
        guard let client else {
            if transcript.running { transcript.hostGone() }
            stateLabel = transcript.statusText
            return
        }
        client.connect()
        let runId = runId
        frameWatch = client.events
            .filter { $0.runId == runId }
            .sink { [weak self] frame in self?.take(frame) }
        resync()
    }

    override func perform(_ action: String) -> Bool {
        switch action {
        case "lucaRun.stop": stopRun()
        case "lucaRun.reload": resync()
        case "lucaRun.restart": restartHost()
        default: return false
        }
        return true
    }

    override func runCommand(_ verb: String, _ rest: String) -> Bool {
        guard verb == "stop" else { return false }
        stopRun()
        return true
    }

    func stopRun() {
        guard let host, transcript.running else { return Shell.shared.flash("Nothing running") }
        let runId = runId
        Task {
            do { try await host.stop(run: runId) } catch { Shell.shared.flash(ErrorText.message(error)) }
        }
    }

    private func take(_ frame: WorkbenchEvent) {
        // Frames before the first read: the read has them all.
        guard transcript.runId == runId else { return }
        let whole = transcript.take(frame)
        stateLabel = transcript.statusText
        if !whole || frame.type == "run-exit" { resync() }
    }

    private func resync() {
        guard let host else { return }
        loadTask?.cancel()
        let runId = runId
        loadTask = Task { [weak self] in
            do {
                let run = try await host.run(runId)
                guard let self, !Task.isCancelled else { return }
                if self.transcript.runId == runId { self.transcript.replace(with: run) } else { self.transcript = RunTranscript(run) }
                self.title = run.display
                self.error = nil
                self.stateLabel = self.transcript.statusText
            } catch {
                guard let self, !Task.isCancelled else { return }
                // The host keeps the last finished runs only, and none across a restart.
                self.error = "The host no longer has this run (\(ErrorText.message(error)))"
                self.stateLabel = "gone"
            }
        }
    }

    override func stop() {
        loadTask?.cancel()
        frameWatch = nil
        super.stop()
    }
}

struct RunView: View {
    @ObservedObject var model: RunContent

    private var p: KitPalette { Theme.palette }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: KitTokens.Space.s7) {
                    WorkbenchHostLine(status: model.hostStatus)
                    if let error = model.error {
                        Text(error).font(WorkbenchStyle.ui(KitTokens.TypeScale.sm)).foregroundStyle(p.bad.color).lineLimit(3)
                    }
                    header
                    if model.transcript.runId != nil {
                        WorkbenchSectionTitle(title: "Output", note: model.transcript.dropped > 0 ? "\(model.transcript.dropped) earlier chunks dropped" : nil)
                        RunTranscriptCard(transcript: model.transcript, tint: statusColor)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, WorkbenchStyle.Gap.page)
                .padding(.vertical, WorkbenchStyle.Gap.page - KitTokens.Space.s2)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onChange(of: model.transcript.nextSeq) { _, _ in
                if model.transcript.running { proxy.scrollTo("end", anchor: .bottom) }
            }
        }
        .background(p.surface.color)
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
            Text(model.transcript.display.isEmpty ? model.runId : model.transcript.display)
                .font(WorkbenchStyle.code(KitTokens.TypeScale.lg, weight: .semibold))
                .foregroundStyle(p.text.color)
                .textSelection(.enabled)
                .lineLimit(3)
            Spacer(minLength: 0)
            if model.transcript.running {
                Button { model.stopRun() } label: {
                    Label("Stop", systemImage: "stop.fill")
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .semibold))
                        .padding(.horizontal, KitTokens.Space.s6)
                        .padding(.vertical, KitTokens.Space.s3)
                        .background(Capsule().fill(p.bad.color.opacity(0.15)))
                        .foregroundStyle(p.bad.color)
                }
                .buttonStyle(.plain)
                .keyBadge("lucaRun.stop")
                .hintTarget("lucaRun.stop", in: model.hints) { model.stopRun() }
                ProgressView().controlSize(.small)
            }
            if let status = model.transcript.statusText {
                WorkbenchTag(text: status, color: statusColor)
            }
        }
    }

    private var statusColor: Color {
        let t = model.transcript
        if t.running { return p.info.color }
        if t.stopped { return p.warn.color }
        return t.code == 0 ? p.good.color : p.bad.color
    }
}
