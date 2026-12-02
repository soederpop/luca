import SwiftUI
import AppKit
import SwiftTerm

/// `luca://<project>/terminal`: a login shell in the project's folder
/// (SwiftTerm).
/// `i` gives it the keyboard. In Insert mode every key goes to the shell,
/// `Esc` too, except `Mod` keys and the app's few global keys; `Mod-Esc`
/// gives the keys back. A click into the shell switches to Insert on the
/// first key (the shell checks focus on every key). The shell lives as long
/// as the tile.
///
/// `?run=<name>` types one of `startCommands` into the new shell, so a
/// command that asks questions (`luca setup`) gets a real terminal. Only
/// those names run: a web page may open tiles of its project, and must not
/// get to type into a shell. The option is dropped once typed, so a restored
/// tile is a plain shell.
///
/// `:luca …` and `:!…` run any command: the command line hands it over in
/// memory (`runAddress`), never in the address, so a page cannot do the same.
///
/// When a local shell exits (`exit`, `Ctrl-d`) the tile closes. A shell on
/// another machine stays with its exit code, since a dropped link ends it too.
@MainActor
final class TerminalContent: TileContent, LocalProcessTerminalViewDelegate {
    static let kind = TileKind(id: "luca-terminal", label: "Terminal", glyph: "terminal") { uri, owner in
        TerminalContent(uri: uri, owner: owner)
    }

    let terminal = LocalProcessTerminalView(frame: .zero)
    @Published private(set) var exited: Int32?
    @Published private(set) var folder: String?
    private var started = false
    nonisolated(unsafe) private var schemeObserver: NSObjectProtocol?

    let projectId: String
    private var isRemote: Bool { ProjectHub.shared.project(projectId)?.host != nil }

    /// The first-time-user guide opens `claude`, `codex`, `chat-model`,
    /// `chat-model-e4b`, `endpoint` and `tailscale`: install if missing, then sign in. A CLI the installer just wrote may
    /// not be on this shell's PATH yet, so they try its usual place too.
    static let startCommands: [String: String] = [
        "setup": "luca setup",
        "claude": #"command -v claude >/dev/null || [ -x ~/.local/bin/claude ] || curl -fsSL https://claude.ai/install.sh | bash; export PATH="$HOME/.local/bin:$PATH"; claude auth login && claude auth status --text"#,
        "codex": #"command -v codex >/dev/null || { if command -v brew >/dev/null; then brew install --cask codex; elif command -v npm >/dev/null; then npm install -g @openai/codex; else echo "Codex needs Homebrew (https://brew.sh) or Node (https://nodejs.org). Install one, then try again."; fi; }; command -v codex >/dev/null && codex login && codex login status"#,
        "chat-model": "luca setup --chat-model",
        // The better local model, for a Mac with the memory for it (the guide checks).
        "chat-model-e4b": "luca setup --chat-model-name gemma-4-E4B-it-Q4_K_M",
        // A hosted OpenAI-compatible endpoint: Cloudflare Workers AI, OpenRouter
        // or any base URL. The key is typed here, never in a page.
        "endpoint": "luca setup --endpoint",
        // Tailscale (the first-time-user guide): open the app when it is
        // there, else install Homebrew's cask and open it, else show the
        // download page in the browser. Sign-in happens in the app.
        "tailscale": #"if [ -d /Applications/Tailscale.app ]; then open -a Tailscale; elif command -v tailscale >/dev/null; then tailscale up; elif command -v brew >/dev/null; then brew install --cask tailscale-app && open -a Tailscale; else open https://tailscale.com/download/mac; fi"#,
        // Computer use (the AI tile): cua-driver's own installer when it is
        // missing, then its permission flow, which opens CuaDriver so macOS
        // asks for Accessibility and Screen Recording in its name.
        "cua-driver": #"command -v cua-driver >/dev/null || [ -x ~/.local/bin/cua-driver ] || /bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"; export PATH="$HOME/.local/bin:$PATH"; cua-driver permissions grant"#,
        "cua-permissions": #"export PATH="$HOME/.local/bin:$PATH"; cua-driver permissions grant"#,
        // Speech-to-text on this Mac (the voice tile): whisper.cpp, then its small English model.
        "whisper-cpp": #"command -v whisper-cli >/dev/null || brew install whisper-cpp; luca eval "await container.feature('whisperCli').downloadModel('base.en')""#,
    ]

    /// Commands the command line handed over, by terminal id. Read once, at launch.
    private static var pendingRuns: [String: String] = [:]

    /// A new terminal (its own id) that types `command` once its shell is up.
    static func runAddress(project: String, command: String) -> TileURI {
        let id = "run-" + String(UUID().uuidString.prefix(8)).lowercased()
        pendingRuns[id] = command
        return TileURI.luca(project: project, tool: "terminal", id: id)
    }

    /// True once `stop()` ends the shell: the tile is closing or the app
    /// quits, so the exit must not close it again.
    private var stopping = false
    /// Our own watch on the shell's pid. SwiftTerm's misses most exits: the
    /// pty's end of file arrives first and cancels its watcher.
    private var exitWatch: DispatchSourceProcess?

    /// A terminal of its own (id = the name) that runs one of `startCommands`.
    nonisolated static func startAddress(project: String, command: String) -> TileURI {
        TileURI.luca(project: project, tool: "terminal", id: command, options: [.init(name: "run", value: command)])
    }

    /// A terminal of its own (id `setup`) that runs `luca setup`.
    nonisolated static func setupAddress(project: String) -> TileURI {
        TileURI.luca(project: project, tool: "terminal", id: "setup", options: [.init(name: "run", value: "setup")])
    }

    init(uri: TileURI, owner: String) {
        projectId = uri.authority
        super.init(kindId: Self.kind.id, uri: uri, owner: owner, title: "terminal · " + ProjectHub.shared.displayName(uri.authority))
        terminal.font = NSFont.monospacedSystemFont(ofSize: KitTokens.TypeScale.sm, weight: .regular)
        terminal.processDelegate = self
        applyColors()
        // A theme switch repaints the open shell, not only new ones.
        schemeObserver = NotificationCenter.default.addObserver(forName: .tilesSchemeChanged, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.applyColors() }
        }
    }

    deinit {
        if let schemeObserver { NotificationCenter.default.removeObserver(schemeObserver) }
    }

    override func makeBody() -> AnyView { AnyView(TerminalTileView(model: self)) }

    /// The folder comes from the known projects; the shell needs no host.
    override func start() {
        launch()
    }

    private func launch() {
        guard !started else { return }
        guard let project = ProjectHub.shared.project(projectId) else {
            stateLabel = "no folder"
            return
        }
        let path = project.path
        var env = ProcessInfo.processInfo.environment
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env["LANG"] = env["LANG"] ?? "en_US.UTF-8"
        if let host = project.host {
            // A project on another machine: a shell there, in its folder.
            started = true
            folder = project.place
            exited = nil
            terminal.startProcess(executable: "/usr/bin/ssh", args: RemoteProject.shellArguments(host: host, path: path),
                                  environment: env.map { "\($0.key)=\($0.value)" }, execName: "ssh")
            watchExit()
            stateLabel = "ssh \(host)"
            typeStartCommand()
            return
        }
        guard FileManager.default.fileExists(atPath: path) else {
            stateLabel = "no folder"
            return
        }
        started = true
        folder = path
        exited = nil
        let shell = env["SHELL"].flatMap { FileManager.default.isExecutableFile(atPath: $0) ? $0 : nil } ?? "/bin/zsh"
        let name = "-" + (shell as NSString).lastPathComponent
        terminal.startProcess(executable: shell, args: [], environment: env.map { "\($0.key)=\($0.value)" }, execName: name, currentDirectory: path)
        watchExit()
        stateLabel = (shell as NSString).lastPathComponent
        typeStartCommand()
    }

    /// The shell reads it once it is up: typed input waits in the terminal.
    private func typeStartCommand() {
        if let id = uri.id, let command = Self.pendingRuns.removeValue(forKey: id) {
            return typeAndFocus(command)
        }
        guard let name = uri.option("run") else { return }
        uri = uri.with(option: "run", nil)
        Shell.shared.scheduleSave()
        guard let command = Self.startCommands[name] else {
            return Shell.shared.flash("No start command '\(name)'. Known: \(Self.startCommands.keys.sorted().joined(separator: ", "))")
        }
        typeAndFocus(command)
    }

    private func typeAndFocus(_ command: String) {
        stateLabel = command
        terminal.send(txt: command + "\n")
        // It may ask questions: give it the keyboard once its window is up.
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard let self, Shell.shared.focusedId == self.tileId, self.terminal.window != nil else { return }
            _ = self.perform("terminal.insert")
        }
    }

    private func applyColors() {
        let p = Theme.palette
        terminal.nativeBackgroundColor = NSColor(p.inset.color)
        terminal.nativeForegroundColor = NSColor(p.textBody.color)
        terminal.caretColor = NSColor(p.accent.color)
        terminal.installColors(p.terminalColors(dark: ThemeSettings.currentDark).map(Self.termColor))
    }

    /// SwiftTerm takes 16-bit channels.
    private static func termColor(_ c: KitColor) -> SwiftTerm.Color {
        SwiftTerm.Color(red: UInt16(c.red * 65535), green: UInt16(c.green * 65535), blue: UInt16(c.blue * 65535))
    }

    override var editorHasKeyboard: Bool { terminal.window?.firstResponder === terminal }

    /// `Esc` belongs to the shell (vim, less) while it has the keyboard.
    override func passesEscape() -> Bool { editorHasKeyboard }

    override func perform(_ action: String) -> Bool {
        switch action {
        case "terminal.insert":
            terminal.window?.makeFirstResponder(terminal)
            Shell.shared.syncTextMode()
        case "terminal.restart":
            if exited == nil {
                Shell.shared.flash("The shell is still running")
            } else {
                started = false
                launch()
            }
        default: return false
        }
        return true
    }

    override func stop() {
        stopping = true
        if exited == nil, started { terminal.terminate() }
        super.stop()
    }

    // MARK: LocalProcessTerminalViewDelegate

    nonisolated func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}

    nonisolated func setTerminalTitle(source: LocalProcessTerminalView, title: String) {
        Task { @MainActor in
            if !title.isEmpty { self.stateLabel = title }
        }
    }

    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}

    nonisolated func processTerminated(source: TerminalView, exitCode: Int32?) {
        Task { @MainActor in self.shellEnded(exitCode) }
    }

    private func watchExit() {
        exitWatch?.cancel()
        let pid = terminal.process.shellPid
        guard pid > 0 else { return }
        let watch = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
        watch.setEventHandler { [weak self] in
            var status: Int32 = 0
            // Reaps it too: SwiftTerm only waits in the path it missed.
            let code: Int32? = waitpid(pid, &status, WNOHANG) == pid ? (status >> 8) & 0xff : nil
            MainActor.assumeIsolated { self?.shellEnded(code) }
        }
        exitWatch = watch
        watch.resume()
    }

    /// Either watcher may report the exit; the first one counts.
    private func shellEnded(_ exitCode: Int32?) {
        exitWatch?.cancel()
        exitWatch = nil
        guard started, exited == nil else { return }
        exited = exitCode ?? 0
        stateLabel = "exited \(exitCode ?? 0)"
        if editorHasKeyboard { Shell.shared.leaveEditor() }
        // A local shell's end is the user's `exit`: the tile goes with it.
        guard !stopping, !isRemote else { return }
        Shell.shared.close(tileId)
    }
}

private struct TerminalHost: NSViewRepresentable {
    let view: LocalProcessTerminalView
    func makeNSView(context: Context) -> LocalProcessTerminalView { view }
    func updateNSView(_ nsView: LocalProcessTerminalView, context: Context) {}
}

struct TerminalTileView: View {
    @ObservedObject var model: TerminalContent

    var body: some View {
        VStack(spacing: 0) {
            TerminalHost(view: model.terminal)
                .padding(KitTokens.Space.s5)
                .background(Theme.palette.inset.color)
            HStack(spacing: KitTokens.Space.s5) {
                Text(model.folder.map { ($0 as NSString).abbreviatingWithTildeInPath } ?? "no project folder")
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                    .lineLimit(1).truncationMode(.head)
                    .foregroundStyle(Theme.ownerColor(model.owner))
                Spacer()
                if let code = model.exited {
                    Text("exited \(code)").foregroundStyle(Theme.palette.warn.color)
                    Text("new shell").keyBadge("terminal.restart", leading: true)
                }
                Text("type").keyBadge("terminal.insert", leading: true)
                Text("back to Normal").keyBadge("terminal.leave", leading: true)
            }
            .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
            .foregroundStyle(Color.kitMuted)
            .padding(.horizontal, KitTokens.Space.s6)
            .padding(.vertical, KitTokens.Space.s4)
        }
        .background(Theme.palette.surface.color)
    }
}
