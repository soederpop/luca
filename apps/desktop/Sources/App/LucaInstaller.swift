import Foundation
import Darwin

/// Puts the `luca` binary on this Mac when the app finds none, so a person
/// who only dragged the app out of the DMG gets a working setup.
///
/// It does what `install.sh` does: the newest `luca-darwin-arm64` from the
/// latest GitHub release goes to `~/.luca/bin/luca`, and that folder is added
/// to the PATH in the shell's startup file, so `luca` works in Terminal and in
/// Claude Code too. `luca self-update` then keeps it current.
///
/// It runs only when the host command is `luca` (no `LUCA_DESKTOP_HOST_COMMAND`
/// or `hostCommand` setting points elsewhere) and no `luca` is found on the
/// login shell's PATH or in the usual folders. A host that starts while the
/// download runs waits for it (`ready()`).
@MainActor
final class LucaInstaller {
    static let shared = LucaInstaller()

    nonisolated static let repo = "soederpop/luca"
    nonisolated static let binaryName = "luca-darwin-arm64"
    nonisolated static var downloadURL: URL {
        URL(string: "https://github.com/\(repo)/releases/latest/download/\(binaryName)")!
    }

    /// `~/.luca/bin`, the folder `install.sh` uses. `LUCA_INSTALL_DIR` moves
    /// it, as it does for the script.
    nonisolated static func installDir(home: String, environment: [String: String]) -> String {
        if let dir = environment["LUCA_INSTALL_DIR"], !dir.isEmpty { return dir }
        return "\(home)/.luca/bin"
    }

    private var task: Task<Void, Never>?

    /// Starts the check once. Safe to call again.
    func start() {
        guard task == nil else { return }
        task = Task { await self.run() }
    }

    /// Returns when the check (and any download) is over.
    func ready() async {
        start()
        await task?.value
    }

    private func run() async {
        let env = ProcessInfo.processInfo.environment
        let settings = try? String(contentsOf: ProjectHub.settings, encoding: .utf8)
        guard HostCommand.words(settings: settings, environment: env).first == "luca" else { return }

        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let dir = Self.installDir(home: home, environment: env)
        let loginPath = await Task.detached { ProjectHub.readLoginPath() }.value
        let search = HostCommand.searchPath(loginPath: loginPath, environmentPath: env["PATH"], home: home)
        if let found = HostCommand.executable("luca", searchPath: search, home: home, isExecutable: { FileManager.default.isExecutableFile(atPath: $0) }) {
            AppLogger.info("luca: found at \(found)")
            return
        }

        Shell.shared.holdNote("Setting up luca. This takes a minute the first time…")
        AppLogger.info("luca: none found, downloading \(Self.downloadURL) to \(dir)")
        do {
            let target = try await Self.download(to: dir)
            let version = try await Task.detached { try Self.checkVersion(target) }.value
            AppLogger.info("luca: installed \(target) (\(version))")
            let shell = env["SHELL"] ?? "/bin/zsh"
            if let edit = ShellPathLine.edit(shell: shell, home: home, dir: dir) {
                do {
                    if try ShellPathLine.apply(edit) { AppLogger.info("luca: added \(dir) to PATH in \(edit.file)") }
                } catch {
                    // Not fatal: the app finds ~/.luca/bin on its own.
                    AppLogger.error("luca: could not update \(edit.file): \(error)")
                }
            }
            Shell.shared.flash("luca is ready (\(version))")
        } catch {
            AppLogger.error("luca: install failed: \(error)")
            Shell.shared.flash("Could not set up luca")
            Self.showFailure(error)
        }
    }

    /// Downloads to a temp name in `dir`, then moves it into place, so a
    /// half-done download never sits at `luca`.
    nonisolated static func download(to dir: String) async throws -> String {
        let (temp, response) = try await URLSession.shared.download(from: downloadURL)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw InstallError.http(code)
        }
        let fm = FileManager.default
        try fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let partial = "\(dir)/luca.download"
        let target = "\(dir)/luca"
        try? fm.removeItem(atPath: partial)
        try fm.moveItem(atPath: temp.path, toPath: partial)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: partial)
        // The binary is notarized, but a quarantine flag would still stop it
        // from running without a click in a dialog this app never shows.
        removexattr(partial, "com.apple.quarantine", 0)
        if fm.fileExists(atPath: target) { try fm.removeItem(atPath: target) }
        try fm.moveItem(atPath: partial, toPath: target)
        return target
    }

    /// Runs `luca --version` and returns its first line. A binary that does
    /// not run is removed, so the next launch tries again.
    nonisolated static func checkVersion(_ path: String) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = ["--version"]
        let out = Pipe()
        process.standardOutput = out
        process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        try process.run()
        let end = Date().addingTimeInterval(60)
        while process.isRunning, Date() < end { Thread.sleep(forTimeInterval: 0.1) }
        if process.isRunning { process.terminate() }
        let text = String(decoding: out.fileHandleForReading.availableData, as: UTF8.self)
        guard process.terminationStatus == 0, let line = text.split(separator: "\n").first else {
            try? FileManager.default.removeItem(atPath: path)
            throw InstallError.doesNotRun(text)
        }
        return line.trimmingCharacters(in: .whitespaces)
    }

    enum InstallError: Error, CustomStringConvertible {
        case http(Int)
        case doesNotRun(String)

        var description: String {
            switch self {
            case .http(let code): return "the download answered HTTP \(code)"
            case .doesNotRun(let text): return "the downloaded luca did not run" + (text.isEmpty ? "" : ": \(text)")
            }
        }
    }

    /// A palette question, as the rest of the app asks (no modal alert).
    private static func showFailure(_ error: Error) {
        PaletteController.shared.confirm("Luca Desktop could not download luca, which it needs to open projects. Check the internet connection. (\(error))", yes: "Try again") {
            shared.task = nil
            shared.start()
        }
    }
}

/// The line that puts the luca folder on the PATH, and where it goes. Same
/// files and lines as `install.sh`, so the two never add it twice.
enum ShellPathLine {
    struct Edit: Equatable {
        let file: String
        let line: String
    }

    /// Nil for a shell `install.sh` does not edit either.
    static func edit(shell: String, home: String, dir: String) -> Edit? {
        let line = "export PATH=\"\(dir):$PATH\""
        switch (shell as NSString).lastPathComponent {
        // .zshenv: zsh reads .zshrc only in interactive shells.
        case "zsh": return Edit(file: "\(home)/.zshenv", line: line)
        case "bash": return Edit(file: "\(home)/.bash_profile", line: line)
        case "fish": return Edit(file: "\(home)/.config/fish/config.fish", line: "fish_add_path \(dir)")
        default: return nil
        }
    }

    /// The file's new text, or nil when the line is already there.
    static func appended(to text: String?, line: String) -> String? {
        let text = text ?? ""
        if text.contains(line) { return nil }
        let gap = text.isEmpty || text.hasSuffix("\n") ? "" : "\n"
        return text + gap + "\n# Added by the Luca installer\n" + line + "\n"
    }

    /// True when the file changed.
    static func apply(_ edit: Edit) throws -> Bool {
        let current = try? String(contentsOfFile: edit.file, encoding: .utf8)
        guard let next = appended(to: current, line: edit.line) else { return false }
        try FileManager.default.createDirectory(atPath: (edit.file as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try next.write(toFile: edit.file, atomically: true, encoding: .utf8)
        return true
    }
}
