import AppKit

/// The height of a chat's message box. By itself the box grows with the
/// text. A drag of the rule over it, or `:box <lines>`, sets a height it
/// keeps. Every chat has the same one, kept in the app's defaults; 0 is
/// automatic. All of it is pure, so `DocsAndChatTests` checks it.
enum ChatMessageBox {
    static let key = "lucaDesktop.chat.messageBoxHeight"
    /// Lines the box grows to by itself before the text scrolls.
    static let autoLines = 10
    /// The box never takes more of the tile than this: the transcript stays in view.
    static let tileShare: CGFloat = 0.6

    /// One line of message text, in points, at this text size.
    static func lineHeight(textSize: CGFloat) -> CGFloat {
        NSLayoutManager().defaultLineHeight(for: .systemFont(ofSize: textSize))
    }

    /// The height to draw: the kept one, cut to the tile's share. `tile` is
    /// 0 until the tile is measured.
    static func shown(height: CGFloat, tile: CGFloat) -> CGFloat {
        guard height > 0 else { return 0 }
        return tile > 0 ? min(height, (tile * tileShare).rounded()) : height
    }

    /// The lines the text takes before it scrolls: what fits in the box, and
    /// never fewer than the automatic box gives.
    static func maxLines(height: CGFloat, textSize: CGFloat) -> Int {
        max(autoLines, Int(height / lineHeight(textSize: textSize)))
    }

    /// The height after a drag of `drag` points (up is negative) that began
    /// at `start`. Under two lines the box is automatic again.
    static func height(start: CGFloat, drag: CGFloat, tile: CGFloat, textSize: CGFloat) -> CGFloat {
        let wanted = min(start - drag, (tile * tileShare).rounded())
        return wanted < lineHeight(textSize: textSize) * 2 ? 0 : wanted.rounded()
    }

    /// What `:box` takes: a number of lines, or `auto`. Nil for anything else.
    static func height(typed: String, textSize: CGFloat) -> CGFloat? {
        let word = typed.trimmingCharacters(in: .whitespaces).lowercased()
        if word == "auto" { return 0 }
        guard let lines = Int(word), (1...80).contains(lines) else { return nil }
        return lines == 1 ? 0 : (CGFloat(lines) * lineHeight(textSize: textSize)).rounded(.up)
    }
}
