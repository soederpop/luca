import AppKit
import SwiftUI
import Yams

/// The code font, from `fonts.mono` in `~/.luca/desktop/settings.yml`:
///
///     fonts:
///       mono: Operator Mono
///
/// A family name (as Font Book shows it) or a PostScript name. Read once at
/// launch, so a change needs a restart. A name that is not installed falls
/// back to the system monospace font. It reaches chrome text, code,
/// terminals, nvim, the console input, markdown code and web tiles
/// (`--al-font-mono`).
enum FontSettings {
    /// The web kit's default monospace stack (`FONTS.mono` in
    /// src/web/desktop/tokens.ts). A custom font goes in front of it.
    static let webMonoStack = "ui-monospace, \"SF Mono\", Menlo, monospace"

    /// The configured mono font name, or nil for the system font. Nil when
    /// the key is missing, empty or not a string.
    static func monoName(settings yaml: String) -> String? {
        guard let root = (try? Yams.load(yaml: yaml)) as? [String: Any],
              let fonts = root["fonts"] as? [String: Any],
              let mono = (fonts["mono"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !mono.isEmpty else { return nil }
        return mono
    }

    /// The configured mono font, but only when it is installed.
    nonisolated(unsafe) static var mono: String? = {
        guard let text = try? String(contentsOf: TilesPaths.root.appendingPathComponent("settings.yml"), encoding: .utf8),
              let name = monoName(settings: text) else { return nil }
        return resolve(name, size: 12, weight: .regular) == nil ? nil : name
    }()

    /// `--al-font-mono` for web tiles.
    static func webMono(_ name: String?) -> String {
        guard let name else { return webMonoStack }
        return "\"\(name.replacingOccurrences(of: "\"", with: ""))\", " + webMonoStack
    }

    static func monoNSFont(size: CGFloat, weight: NSFont.Weight = .regular) -> NSFont {
        if let mono, let font = resolve(mono, size: size, weight: weight) { return font }
        return .monospacedSystemFont(ofSize: size, weight: weight)
    }

    static func monoFont(size: CGFloat, weight: Font.Weight = .regular) -> Font {
        guard mono != nil else { return .system(size: size, weight: weight, design: .monospaced) }
        return Font(monoNSFont(size: size, weight: nsWeight(weight)) as CTFont)
    }

    /// A family name first, so the weight picks the right face (Book,
    /// Medium, Bold); `NSFont(name:)` on a family name can return any face.
    /// Then a PostScript name, which is one face at any weight.
    static func resolve(_ name: String, size: CGFloat, weight: NSFont.Weight) -> NSFont? {
        if let font = NSFontManager.shared.font(withFamily: name, traits: [], weight: managerWeight(weight), size: size) {
            return font
        }
        guard let font = NSFont(name: name, size: size), font.fontName == name else { return nil }
        return font
    }

    /// NSFontManager's 0...15 scale: 5 is regular, 9 is bold.
    static func managerWeight(_ weight: NSFont.Weight) -> Int {
        switch weight {
        case ..<NSFont.Weight.thin: return 2
        case ..<NSFont.Weight.light: return 3
        case ..<NSFont.Weight.regular: return 4
        case ..<NSFont.Weight.medium: return 5
        case ..<NSFont.Weight.semibold: return 6
        case ..<NSFont.Weight.bold: return 8
        case ..<NSFont.Weight.heavy: return 9
        case ..<NSFont.Weight.black: return 10
        default: return 11
        }
    }

    static func nsWeight(_ weight: Font.Weight) -> NSFont.Weight {
        switch weight {
        case .ultraLight: return .ultraLight
        case .thin: return .thin
        case .light: return .light
        case .medium: return .medium
        case .semibold: return .semibold
        case .bold: return .bold
        case .heavy: return .heavy
        case .black: return .black
        default: return .regular
        }
    }
}
