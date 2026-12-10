import AppKit

/// Tile pictures and movies (`TileCapture`): `Space i` the tile with its
/// group, `Space I` the tile alone, `Space V` a movie of the group (again
/// stops it), `:capture image|tile|video|stop`, and the whole display with
/// `:capture screen|screen-video`.
extension Shell {
    enum CaptureWhat: String {
        case image, tile, video, stop, screen
        case screenVideo = "screen-video"

        var isMovie: Bool { self == .video || self == .screenVideo }
    }

    func capture(_ what: CaptureWhat) {
        let recorder = TileCapture.shared
        if what == .stop || (what.isMovie && recorder.isRecording) {
            guard recorder.isRecording else { return flash("Not recording") }
            Task { [weak self] in
                do { self?.captured(try await recorder.stopMovie(), movie: true) }
                catch { AppLogger.info("Luca Desktop: capture: \(ErrorText.message(error))"); self?.flash(ErrorText.message(error)) }
            }
            return
        }
        let screen = what == .screen || what == .screenVideo
        guard let target = screen ? screenTarget() : captureTarget(alone: what == .tile) else { return flash("No tile in focus to capture") }
        Task { [weak self] in
            do {
                if what.isMovie {
                    let url = try await recorder.startMovie(target)
                    // The movie key stops any movie, a screen one too.
                    let key = self?.keymap.map.keyLabel(for: "capture.video") ?? ":capture stop"
                    self?.flash("Recording \(url.lastPathComponent). \(key) stops it")
                } else {
                    self?.captured(try await recorder.image(target), movie: false)
                }
            } catch {
                AppLogger.info("Luca Desktop: capture: \(ErrorText.message(error))"); self?.flash(ErrorText.message(error))
            }
        }
    }

    /// `:capture audio|mic [on|off]`: what movies record. No word toggles.
    /// Kept across launches. True when `rest` was one of these.
    func captureSound(_ rest: String) -> Bool {
        let words = rest.split(separator: " ").map(String.init)
        guard let which = words.first, ["audio", "mic"].contains(which) else { return false }
        let recorder = TileCapture.shared
        let now = which == "audio" ? recorder.systemAudio : recorder.microphone
        let next: Bool
        switch words.count > 1 ? words[1] : "" {
        case "on": next = true
        case "off": next = false
        case "": next = !now
        default: flash("Usage: capture \(which) [on | off]"); return true
        }
        if which == "audio" { recorder.systemAudio = next } else { recorder.microphone = next }
        flash(Self.soundNote(which == "audio", on: next, recorder: recorder))
        return true
    }

    /// What a sound toggle did, in one line.
    static func soundNote(_ system: Bool, on: Bool, recorder: TileCapture) -> String {
        if !system, on, recorder.isRecording, !recorder.micTrack { return "The mic joins the next movie: this one started without it" }
        return "\(system ? "The Mac's sound" : "The mic") in movies: \(on ? "on" : "off")"
    }

    private func captured(_ url: URL, movie: Bool) {
        flash("Saved \(movie ? "movie" : "picture") \((url.path as NSString).abbreviatingWithTildeInPath)")
    }

    /// The whole display the tile in focus is on (the main one with no tile).
    func screenTarget() -> TileCapture.Target {
        let window = focusedTile?.controller?.window
        let project = focusedTile.flatMap { ProjectHub.project(ofOwner: $0.owner) }
        return TileCapture.Target(
            windows: window.map { [$0] } ?? [],
            wholeScreen: true,
            project: project.flatMap { ProjectHub.shared.localFolder($0) },
            label: focusedTile.map { Self.ownerName($0.owner) } ?? "desktop",
            what: "screen")
    }

    /// The tile in focus, with the rest of its group unless `alone`. Only
    /// tiles that are on screen.
    func captureTarget(alone: Bool) -> TileCapture.Target? {
        guard let focused = focusedTile else { return nil }
        let ids = alone ? [focused.id] : workspace.members(of: focused.id)
        let windows = ids.compactMap { tiles[$0]?.controller?.window }.filter(\.isVisible)
        guard !windows.isEmpty else { return nil }
        let project = ProjectHub.project(ofOwner: focused.owner)
        return TileCapture.Target(
            windows: windows,
            project: project.flatMap { ProjectHub.shared.localFolder($0) },
            label: Self.ownerName(focused.owner),
            what: windows.count > 1 ? "group" : focused.content.kindId)
    }
}
