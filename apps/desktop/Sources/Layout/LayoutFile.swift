import Foundation
import CoreGraphics
import Yams

/// A saved arrangement: `~/.luca/desktop/layouts/<name>.yml`.
///
/// A shape for a number of tiles, not a list of tiles. Loading it puts the
/// workspace's own tiles into its slots, in reading order, and only when the
/// counts match. Organized: `root` is a tree of `slot`s, `split`s and
/// `stack`s, and `floating` holds frames outside it. Free: `tiles`, each a
/// `frame`. A frame is `[x, y, w, h]` as fractions of the screen, from the
/// top left. Pure, so save, parse and build are tested without windows.
///
/// Files from before held tile addresses (`tile: luca://…`), `params` and
/// `group`s. They still load: the addresses, params and groups are ignored
/// and the shape is kept.
struct LayoutFile: Equatable {
    indirect enum Node: Equatable {
        case slot
        case split(SplitAxis, Double, Node, Node)
        /// `count` tiles in one slot, `active` in front.
        case stack(Int, active: Int)

        var count: Int {
            switch self {
            case .slot: return 1
            case .split(_, _, let a, let b): return a.count + b.count
            case .stack(let n, _): return n
            }
        }
    }

    var name: String
    var mode: WorkspaceMode
    var root: Node?
    /// Organized: frames of tiles outside the tree.
    var floating: [[Double]] = []
    /// Free: one frame per tile.
    var tiles: [[Double]] = []

    /// How many tiles it arranges.
    var count: Int {
        mode == .organized ? (root?.count ?? 0) + floating.count : tiles.count
    }

    static func validName(_ name: String) -> Bool {
        !name.isEmpty && !name.hasPrefix(".") && name.range(of: #"^[A-Za-z0-9._-]+$"#, options: .regularExpression) != nil
    }
}

struct LayoutError: Error, LocalizedError, Equatable {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

// MARK: - Parse

extension LayoutFile {
    /// Read a layout file. Throws with the place that is wrong; nothing is
    /// half read.
    static func parse(_ text: String, name fallback: String = "") throws -> LayoutFile {
        let loaded: Any?
        do {
            loaded = try Yams.load(yaml: text)
        } catch {
            throw LayoutError("Not valid YAML: \(error)")
        }
        guard let map = normalized(loaded) as? [String: Any] else { throw LayoutError("A layout is a YAML map (name, mode, root or tiles)") }
        let known: Set<String> = ["name", "mode", "params", "root", "floating", "tiles"]
        if let extra = map.keys.first(where: { !known.contains($0) }) { throw LayoutError("Unknown key '\(extra)'") }

        let name = (map["name"].map { "\($0)" }) ?? fallback
        let modeText = (map["mode"] as? String) ?? (map["tiles"] != nil && map["root"] == nil ? "free" : "organized")
        guard let mode = WorkspaceMode(rawValue: modeText) else { throw LayoutError("mode is free or organized, not '\(modeText)'") }

        var file = LayoutFile(name: name, mode: mode)
        switch mode {
        case .organized:
            if map["tiles"] != nil { throw LayoutError("An organized layout uses root, not tiles") }
            if let root = map["root"] { file.root = try node(root, at: "root") }
            file.floating = try frames(map["floating"], at: "floating")
        case .free:
            if map["root"] != nil { throw LayoutError("A free layout uses tiles with frames, not root") }
            file.tiles = try frames(map["tiles"], at: "tiles")
        }
        if file.count == 0 { throw LayoutError("The layout has no slots") }
        return file
    }

    /// Yams gives `[AnyHashable: Any]` maps; the readers below want string keys.
    private static func normalized(_ value: Any?) -> Any? {
        if let map = value as? [AnyHashable: Any] {
            var out: [String: Any] = [:]
            for (key, inner) in map { out["\(key.base)"] = normalized(inner) }
            return out
        }
        if let list = value as? [Any] { return list.map { normalized($0) ?? NSNull() } }
        return value
    }

    private static func node(_ raw: Any, at path: String) throws -> Node {
        // `slot`, or an old file's tile address.
        if raw is String { return .slot }
        guard let map = raw as? [String: Any] else { throw LayoutError("\(path): a slot, split or stack") }
        if map["slot"] != nil || map["tile"] != nil { return .slot }
        if let inner = map["group"] { return try node(inner, at: "\(path).group") }
        if let raw = map["stack"] {
            let count: Int
            if let n = raw as? Int { count = n }
            else if let items = raw as? [Any] { count = items.count }
            else { throw LayoutError("\(path).stack is a number of tiles") }
            guard count > 0 else { throw LayoutError("\(path).stack holds at least one tile") }
            let active = (map["active"] as? Int) ?? 0
            guard (0..<count).contains(active) else { throw LayoutError("\(path).active is 0 to \(count - 1)") }
            return .stack(count, active: active)
        }
        if let axisText = map["split"] {
            guard let axis = SplitAxis(rawValue: "\(axisText)") else { throw LayoutError("\(path).split is horizontal or vertical") }
            guard let children = map["children"] as? [Any], children.count == 2 else {
                throw LayoutError("\(path): a split has two children")
            }
            let ratio = try number(map["ratio"], at: "\(path).ratio") ?? 0.5
            guard ratio > 0, ratio < 1 else { throw LayoutError("\(path).ratio is between 0 and 1") }
            return .split(axis, LayoutNode.clamp(ratio),
                          try node(children[0], at: "\(path).children[0]"),
                          try node(children[1], at: "\(path).children[1]"))
        }
        throw LayoutError("\(path): a slot, split or stack")
    }

    private static func frames(_ raw: Any?, at path: String) throws -> [[Double]] {
        guard let raw else { return [] }
        guard let items = raw as? [Any] else { throw LayoutError("\(path) is a list of frames") }
        return try items.enumerated().map { index, item in
            let at = "\(path)[\(index)]"
            guard let map = item as? [String: Any], let frameRaw = map["frame"] as? [Any], frameRaw.count == 4 else {
                throw LayoutError("\(at).frame is [x, y, w, h]")
            }
            let frame = try frameRaw.enumerated().map { i, v in try number(v, at: "\(at).frame[\(i)]") ?? 0 }
            guard frame[2] > 0, frame[3] > 0 else { throw LayoutError("\(at).frame: width and height are above 0") }
            return frame
        }
    }

    private static func number(_ raw: Any?, at path: String) throws -> Double? {
        guard let raw else { return nil }
        if let d = raw as? Double { return d }
        if let i = raw as? Int { return Double(i) }
        throw LayoutError("\(path) is a number")
    }
}

// MARK: - Capture and build

extension LayoutFile {
    /// The tiles a layout arranges on this workspace, in reading order:
    /// the tree, then floating tiles (organized), or every tile (free).
    /// Hidden tiles are not counted and stay as they are.
    static func arranged(_ ws: Workspace) -> [UUID] {
        let shown = { (id: UUID) in !ws.hidden.contains(id) }
        switch ws.mode {
        case .organized:
            return (ws.tree?.filtered(shown)?.tiles ?? []) + ws.tiles.filter { ws.floating.contains($0) && shown($0) }
        case .free:
            return ws.tiles.filter(shown)
        }
    }

    /// The shape of the workspace's shown tiles.
    static func capture(_ ws: Workspace, name: String, area: CGRect) -> LayoutFile {
        var file = LayoutFile(name: name, mode: ws.mode)
        let shown = { (id: UUID) in !ws.hidden.contains(id) }
        switch ws.mode {
        case .organized:
            file.root = ws.tree?.filtered(shown).map(shape)
            file.floating = ws.tiles.filter { ws.floating.contains($0) && shown($0) }.compactMap { id in
                ws.frames[id].map { fraction($0, of: area) }
            }
        case .free:
            file.tiles = ws.tiles.filter(shown).compactMap { id in ws.frames[id].map { fraction($0, of: area) } }
        }
        return file
    }

    private static func shape(_ tree: LayoutNode) -> Node {
        switch tree {
        case .leaf: return .slot
        case .stack(let ids, let active): return .stack(ids.count, active: min(max(active, 0), ids.count - 1))
        case .split(let axis, let ratio, let a, let b): return .split(axis, ratio, shape(a), shape(b))
        }
    }

    /// Put `ids` (exactly `count` of them, in reading order) into the shape
    /// on `ws`. Groups, hidden tiles and focus stay. Nil when the counts differ.
    func arrange(_ ids: [UUID], on old: Workspace, area: CGRect, gap: CGFloat) -> Workspace? {
        guard ids.count == count else { return nil }
        var ws = old
        ws.mode = mode
        ws.zoomed = nil
        var next = ids.makeIterator()
        switch mode {
        case .organized:
            ws.tree = root.flatMap { Self.tree($0, ids: &next) }
            ws.floating = []
            for frame in floating {
                guard let id = next.next() else { break }
                ws.floating.insert(id)
                ws.frames[id] = Self.rect(frame, in: area)
            }
            // Hidden tiles float, so they keep a frame for when they show.
            for id in old.tiles where old.hidden.contains(id) { ws.floating.insert(id) }
            ws.applyTree(in: area, gap: gap)
        case .free:
            ws.tree = nil
            ws.floating = []
            for frame in tiles {
                guard let id = next.next() else { break }
                ws.frames[id] = Self.rect(frame, in: area)
            }
        }
        // The arranged tiles in the layout's order, hidden ones after.
        ws.tiles = ids + old.tiles.filter { !ids.contains($0) }
        return ws
    }

    private static func tree(_ node: Node, ids: inout IndexingIterator<[UUID]>) -> LayoutNode? {
        switch node {
        case .slot: return ids.next().map(LayoutNode.leaf)
        case .stack(let n, let active):
            let taken = (0..<n).compactMap { _ in ids.next() }
            return taken.isEmpty ? nil : .stack(taken, active: min(active, taken.count - 1))
        case .split(let axis, let ratio, let a, let b):
            let x = tree(a, ids: &ids), y = tree(b, ids: &ids)
            switch (x, y) {
            case (let x?, let y?): return .split(axis, ratio, x, y)
            case (let x?, nil): return x
            case (nil, let y?): return y
            case (nil, nil): return nil
            }
        }
    }

    /// Screen points to `[x, y, w, h]` fractions, y from the top.
    static func fraction(_ rect: CGRect, of area: CGRect) -> [Double] {
        let w = max(Double(area.width), 1), h = max(Double(area.height), 1)
        let values = [
            Double(rect.minX - area.minX) / w,
            Double(area.maxY - rect.maxY) / h,
            Double(rect.width) / w,
            Double(rect.height) / h,
        ]
        return values.map { ($0 * 100_000).rounded() / 100_000 }
    }

    static func rect(_ frame: [Double], in area: CGRect) -> CGRect {
        guard frame.count == 4 else { return area }
        let w = Double(area.width), h = Double(area.height)
        let width = (frame[2] * w).rounded(), height = (frame[3] * h).rounded()
        let x = (Double(area.minX) + frame[0] * w).rounded()
        let top = Double(area.maxY) - frame[1] * h
        return CGRect(x: x, y: (top - frame[3] * h).rounded(), width: width, height: height)
    }
}

// MARK: - Write

extension LayoutFile {
    /// The file text. Block YAML, keys in a fixed order, so a hand edit
    /// and a diff both read well.
    var yaml: String {
        var lines = [
            "# Luca Desktop layout: a shape for \(count) tiles. :layout load \(name) arranges",
            "# a workspace's \(count) tiles into it, in reading order. :layout edit \(name) opens this file.",
            "# Frames are [x, y, w, h], fractions of the screen from its top left.",
            "name: \(Self.scalar(name))",
            "mode: \(mode.rawValue)",
        ]
        switch mode {
        case .organized:
            if let root {
                lines.append("root:")
                lines += Self.lines(root).map { "  " + $0 }
            }
            if !floating.isEmpty {
                lines.append("floating:")
                lines += floating.flatMap(Self.frameLines)
            }
        case .free:
            lines.append("tiles:")
            lines += tiles.flatMap(Self.frameLines)
        }
        return lines.joined(separator: "\n") + "\n"
    }

    /// A node as the lines of a map (`slot` alone is a plain word).
    private static func lines(_ node: Node) -> [String] {
        switch node {
        case .slot: return ["slot"]
        case .stack(let n, let active):
            return ["stack: \(n)"] + (active != 0 ? ["active: \(active)"] : [])
        case .split(let axis, let ratio, let a, let b):
            return ["split: \(axis.rawValue)", "ratio: \(number(ratio))", "children:"]
                + item(lines(a)) + item(lines(b))
        }
    }

    private static func frameLines(_ frame: [Double]) -> [String] {
        item(["frame: [\(frame.map(number).joined(separator: ", "))]"])
    }

    /// A map as a list item: `- ` on the first line, the rest under it.
    private static func item(_ map: [String]) -> [String] {
        map.enumerated().map { index, line in (index == 0 ? "  - " : "    ") + line }
    }

    private static func number(_ value: Double) -> String {
        let rounded = (value * 100_000).rounded() / 100_000
        if rounded == rounded.rounded() { return String(Int(rounded)) }
        return String(rounded)
    }

    /// Plain when YAML reads it back as the same string, else double quoted.
    static func scalar(_ text: String) -> String {
        let plain = text.range(of: #"^[A-Za-z0-9@{][^\s#,\[\]{}"']*$"#, options: .regularExpression) != nil
            && !text.hasPrefix("{") && !text.contains(": ")
            && !["true", "false", "yes", "no", "null", "on", "off", "~"].contains(text.lowercased())
            && Double(text) == nil
        if plain { return text }
        return "\"" + text.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
    }
}
