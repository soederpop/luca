import AppKit

/// Tile pictures and movies (`TileCapture`): `Space i` the tile with its
/// group, `Space I` the tile alone, `Space V` a movie of the group (again
/// stops it), `:capture image|tile|video|stop`.
extension Shell {
    enum CaptureWhat: String { case image, tile, video, stop }

    func capture(_ what: CaptureWhat) {
        let recorder = TileCapture.shared
        if what == .stop || (what == .video && recorder.isRecording) {
            guard recorder.isRecording else { return flash("Not recording") }
            Task { [weak self] in
                do { self?.captured(try await recorder.stopMovie(), movie: true) }
                catch { self?.flash(ErrorText.message(error)) }
            }
            return
        }
        guard let target = captureTarget(alone: what == .tile) else { return flash("No tile in focus to capture") }
        Task { [weak self] in
            do {
                if what == .video {
                    let url = try await recorder.startMovie(target)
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
