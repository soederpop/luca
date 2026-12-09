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
                catch { self?.flash(ErrorText.message(error)) }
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
                self?.flash(ErrorText.message(error))
            }
        }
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
