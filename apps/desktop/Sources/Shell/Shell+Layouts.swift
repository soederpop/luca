import AppKit

/// Saved layouts (`:layout save|load|edit`, `Space l`) and color themes.
extension Shell {
    // MARK: - Layout files

    static func layoutNames() -> [String] {
        let files = (try? FileManager.default.contentsOfDirectory(at: TilesPaths.layouts, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "yml" }.map { $0.deletingPathExtension().lastPathComponent }.sorted()
    }

    static func readLayout(_ name: String) throws -> LayoutFile {
        guard LayoutFile.validName(name) else { throw LayoutError("Layout names are letters, digits, . _ and -") }
        let url = TilesPaths.layout(name)
        guard let text = try? String(contentsOf: url, encoding: .utf8) else { throw LayoutError("No layout '\(name)' in \(TilesPaths.layouts.path)") }
        return try LayoutFile.parse(text, name: name)
    }

    /// `:layout save|load|edit <name>`, `:layout` alone opens the picker.
    func runLayoutCommand(_ rest: String) {
        let words = rest.split(separator: " ").map(String.init)
        guard let verb = words.first else { return pickLayout() }
        let name = words.count > 1 ? words[1] : ""
        switch verb {
        case "save", "load", "edit":
            guard LayoutFile.validName(name) else { return flash("Usage: layout \(verb) <name> (letters, digits, . _ -)") }
            if verb == "save" { saveLayout(name) }
            else if verb == "edit" { editLayout(name) }
            else { loadLayout(name) }
        case "list", "pick": pickLayout()
        default:
            // `:layout x` loads x.
            if LayoutFile.validName(verb), Self.layoutNames().contains(verb) { loadLayout(verb) }
            else { flash("Usage: layout save|load|edit <name>") }
        }
    }

    /// The shape of the current workspace's tiles. The workspace then
    /// counts as having loaded it, so `:layout edit` re-applies here.
    func saveLayout(_ name: String) {
        let ws = workspace
        guard !LayoutFile.arranged(ws).isEmpty else { return flash("Nothing to save: this workspace has no tiles on screen") }
        let file = LayoutFile.capture(ws, name: name, area: organizedArea(for: current))
        do {
            try FileManager.default.createDirectory(at: TilesPaths.layouts, withIntermediateDirectories: true)
            try file.yaml.write(to: TilesPaths.layout(name), atomically: true, encoding: .utf8)
        } catch {
            return flash("Can't write \(TilesPaths.layout(name).path): \(error.localizedDescription)")
        }
        workspaces[current].layout = LoadedLayout(name: name)
        scheduleSave()
        flash("Saved layout \(name): \(file.count) tiles, \(ws.mode.label)")
    }

    /// Open the file in a source tile. A new name starts from this
    /// workspace's shape, or from an example when it has no tiles.
    func editLayout(_ name: String) {
        let url = TilesPaths.layout(name)
        if !FileManager.default.fileExists(atPath: url.path) {
            if LayoutFile.arranged(workspace).isEmpty {
                try? FileManager.default.createDirectory(at: TilesPaths.layouts, withIntermediateDirectories: true)
                try? Self.exampleLayout(name).write(to: url, atomically: true, encoding: .utf8)
            } else {
                saveLayout(name)
            }
        }
        openOrFocus(TileURI.app("file", id: "layouts/\(name).yml"))
    }

    private static func exampleLayout(_ name: String) -> String {
        """
        # Luca Desktop layout: a shape for 3 tiles. :layout load \(name) arranges
        # a workspace's 3 tiles into it, in reading order.
        name: \(name)
        mode: organized
        root:
          split: horizontal
          ratio: 0.42
          children:
            - slot
            - split: vertical
              ratio: 0.5
              children:
                - slot
                - slot

        """
    }

    /// `Space l`: every saved layout, the ones that fit this workspace's
    /// tile count first. Enter loads it.
    func pickLayout() {
        let names = Self.layoutNames()
        guard !names.isEmpty else { return flash("No layouts yet. :layout save <name> makes one.") }
        let have = LayoutFile.arranged(workspace).count
        let rows: [(fits: Bool, choice: PaletteChoice)] = names.map { name in
            let file = try? Self.readLayout(name)
            let fits = file?.count == have
            let detail: String
            if let file {
                detail = "\(file.count) tiles · \(file.mode.label)" + (fits ? "" : " · this workspace has \(have)")
            } else {
                detail = "does not parse"
            }
            return (fits, PaletteChoice(title: name, detail: detail) { [weak self] in self?.loadLayout(name) })
        }
        PaletteController.shared.choose("arrange this workspace's \(have) tiles",
                                        rows.filter(\.fits).map(\.choice) + rows.filter { !$0.fits }.map(\.choice))
    }

    /// `Space T`, `:theme`: the default look and every named theme.
    func pickTheme() {
        let settings = ThemeSettings.shared
        let mark = { (on: Bool) in on ? " · in use" : "" }
        var items = [PaletteChoice(title: "Default", detail: "follows :set dark | light | system" + mark(settings.themeId == nil)) { [weak self] in
            settings.setTheme(nil)
            self?.flash("Theme: \(settings.themeLabel)")
        }]
        for theme in KitTokens.themes {
            items.append(PaletteChoice(title: theme.label, detail: (theme.dark ? "dark" : "light") + mark(settings.themeId == theme.id)) { [weak self] in
                settings.setTheme(theme.id)
                self?.flash("Theme: \(theme.label)")
            })
        }
        PaletteController.shared.choose("color theme", items)
    }

    /// `:layout load`: arrange this workspace's tiles. A file that does not
    /// parse, or a tile count that differs, changes nothing.
    func loadLayout(_ name: String) {
        let file: LayoutFile
        do { file = try Self.readLayout(name) } catch { return flash("Layout \(name): \(error.localizedDescription)") }
        switch arrange(file, on: current) {
        case .success(let note): flash(note)
        case .failure(let error): flash("Layout \(name): \(error.message). Nothing changed.")
        }
    }

    /// A layout file was saved in a source tile: every workspace that loaded
    /// it takes the new shape, when its tile count still fits.
    func layoutFileSaved(_ url: URL) {
        guard url.deletingLastPathComponent().standardizedFileURL == TilesPaths.layouts.standardizedFileURL else { return }
        let name = url.deletingPathExtension().lastPathComponent
        let targets = workspaces.indices.filter { workspaces[$0].layout?.name == name }
        guard !targets.isEmpty else { return }
        let file: LayoutFile
        do { file = try Self.readLayout(name) } catch { return flash("Layout \(name): \(error.localizedDescription). Nothing changed.") }
        var notes: [String] = []
        for index in targets {
            if case .failure(let error) = arrange(file, on: index) { notes.append("workspace \(index + 1): \(error.message)") }
        }
        flash(notes.isEmpty ? "Layout \(name) updated" : "Layout \(name): " + notes.joined(separator: "; "))
    }

    /// Put the workspace's tiles into the layout's slots, in reading order.
    /// No tile opens or closes.
    @discardableResult
    func arrange(_ file: LayoutFile, on index: Int) -> Result<String, LayoutError> {
        let old = workspaces[index]
        let ids = LayoutFile.arranged(old)
        guard var built = file.arrange(ids, on: old, area: organizedArea(for: index), gap: Self.gap) else {
            return .failure(LayoutError("it arranges \(file.count) tiles, this workspace has \(ids.count)"))
        }
        built.layout = LoadedLayout(name: file.name)
        workspaces[index] = built
        applyLayout(animated: true)
        scheduleSave()
        return .success("Layout \(file.name): \(ids.count) tiles, \(file.mode.label)")
    }
}
