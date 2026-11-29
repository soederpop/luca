import SwiftUI
import Combine

/// What one zoom level belongs to. Canvases, documents, source editors and
/// chats each share one level, so text has the same size in every tile of
/// that sort. A web page keeps its own level: pages differ too much.
enum ZoomScope: Hashable {
    case canvases
    /// A document's preview and rich views.
    case documents
    /// Every source editor: file tiles, a doc's or helper's source view, nvim.
    case editors
    case chats
    /// One page address: project and path, without the query.
    case page(String)

    /// The key in the saved table.
    var key: String {
        switch self {
        case .canvases: return "canvases"
        case .documents: return "documents"
        case .editors: return "editors"
        case .chats: return "chats"
        case .page(let id): return "page:" + id
        }
    }

    /// What a change reaches, for the status line.
    var covers: String {
        switch self {
        case .canvases: return "every canvas"
        case .documents: return "every document"
        case .editors: return "every source editor"
        case .chats: return "every chat"
        case .page: return "this page"
        }
    }
}

/// Zoom levels as numbers: 50% to 300% in steps of 10%. Pure, so it is tested.
enum TileZoom {
    static let standard = 1.0
    static let smallest = 0.5
    static let largest = 3.0
    static let step = 0.1

    static func clamp(_ value: Double) -> Double {
        guard value.isFinite else { return standard }
        return min(largest, max(smallest, (value * 10).rounded() / 10))
    }

    static func stepped(_ value: Double, by steps: Int) -> Double {
        clamp(value + Double(steps) * step)
    }

    static func percent(_ value: Double) -> Int { Int((value * 100).rounded()) }

    /// What `:zoom <text>` asks for: `in`, `out`, `reset`, or a size
    /// (`125`, `125%`, `1.25`). Nil for anything else.
    static func parse(_ text: String, from current: Double) -> Double? {
        let word = text.trimmingCharacters(in: .whitespaces).lowercased()
        switch word {
        case "in", "+": return stepped(current, by: 1)
        case "out", "-": return stepped(current, by: -1)
        case "reset", "default": return standard
        default:
            let digits = word.hasSuffix("%") ? String(word.dropLast()) : word
            guard let number = Double(digits), number > 0 else { return nil }
            // `1.25` is a factor, `125` a percent.
            return clamp(number <= 5 ? number : number / 100)
        }
    }
}

/// The zoom levels the user set, kept in the app's defaults. A level of
/// 100% is not kept. Tiles follow `changes(_:)`; views observe the object.
@MainActor
final class ZoomSettings: ObservableObject {
    static let shared = ZoomSettings()
    static let key = "tiles.zoom"
    /// Where page zoom was kept before every zoom shared one table.
    static let oldPageKey = "page.zoom"

    @Published private(set) var levels: [String: Double]
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        var saved: [String: Double] = [:]
        for (name, value) in defaults.dictionary(forKey: Self.key) ?? [:] {
            if let value = value as? Double { saved[name] = TileZoom.clamp(value) }
        }
        if let old = defaults.dictionary(forKey: Self.oldPageKey) {
            for (id, value) in old {
                let name = ZoomScope.page(id).key
                if let value = value as? Double, saved[name] == nil { saved[name] = TileZoom.clamp(value) }
            }
            defaults.removeObject(forKey: Self.oldPageKey)
            defaults.set(saved, forKey: Self.key)
        }
        levels = saved.filter { $0.value != TileZoom.standard }
    }

    func level(_ scope: ZoomScope) -> CGFloat {
        CGFloat(levels[scope.key] ?? TileZoom.standard)
    }

    /// Set a scope's level. Answers the level kept, after the clamp.
    @discardableResult
    func set(_ value: Double, for scope: ZoomScope) -> Double {
        let next = TileZoom.clamp(value)
        var all = levels
        if next == TileZoom.standard { all.removeValue(forKey: scope.key) } else { all[scope.key] = next }
        guard all != levels else { return next }
        levels = all
        defaults.set(all, forKey: Self.key)
        return next
    }

    /// One scope's level: the current one first, then each change.
    func changes(_ scope: ZoomScope) -> AnyPublisher<CGFloat, Never> {
        let key = scope.key
        return $levels
            .map { CGFloat($0[key] ?? TileZoom.standard) }
            .removeDuplicates()
            .eraseToAnyPublisher()
    }
}
