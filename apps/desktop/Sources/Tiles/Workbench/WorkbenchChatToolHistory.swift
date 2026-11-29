import SwiftUI
import AppKit

/// Every tool call of a chat in the order they ran: the saved turns, then
/// the reply in flight. Pure, so it is tested.
struct ChatToolHistory: Equatable {
    struct Entry: Equatable, Identifiable {
        /// The message that holds the call (nil while the reply is live).
        let messageId: String?
        /// 1-based turn number, counted over assistant messages.
        let turn: Int
        let tool: WorkbenchChatTool
        var id: String { "\(messageId ?? "live")/\(tool.id)" }
        /// Characters in the whole result, what the model had to read. The
        /// host clips `resultText`, so its own count comes first.
        var resultSize: Int { tool.resultSize ?? tool.resultText?.count ?? 0 }
        var argsSize: Int { tool.argsText.count }
        var isLarge: Bool { resultSize >= ChatToolHistory.largeResult }
    }

    /// A result this long (about 5 000 tokens) is drawn red: it eats context.
    static let largeResult = 20_000
    /// An open entry shows at most this much of its arguments or result.
    static let previewLimit = 2_000

    let entries: [Entry]

    init(_ transcript: WorkbenchChatTranscript) {
        var out: [Entry] = []
        var turn = 0
        for message in transcript.messages where message.role == "assistant" {
            turn += 1
            out += message.tools.map { Entry(messageId: message.id, turn: turn, tool: $0) }
        }
        if let live = transcript.live {
            out += live.tools.map { Entry(messageId: nil, turn: turn + 1, tool: $0) }
        }
        entries = out
    }

    var largeCount: Int { entries.filter(\.isLarge).count }
    var totalResultSize: Int { entries.reduce(0) { $0 + $1.resultSize } }

    /// The start of `text` up to `limit` characters, and how many were left out.
    /// `total` is the whole text's length when `text` is already a clip of it.
    static func preview(_ text: String, total: Int? = nil, limit: Int = previewLimit) -> (text: String, hidden: Int) {
        let whole = max(total ?? text.count, text.count)
        guard text.count > limit else { return (text, max(0, whole - text.count)) }
        return (String(text.prefix(limit)), whole - limit)
    }

    /// `812 chars`, `14.2k chars`, `1.3M chars`.
    static func sizeText(_ n: Int) -> String {
        if n < 1_000 { return "\(n) chars" }
        if n < 1_000_000 { return String(format: "%.1fk chars", Double(n) / 1_000) }
        return String(format: "%.1fM chars", Double(n) / 1_000_000)
    }
}

/// The panel at the chat's side (`, i`): one row per tool call, collapsed.
/// A row opens on a click to its arguments and the start of its result;
/// nothing long is ever drawn whole. Results over `largeResult` are red.
struct ChatToolHistoryPanel: View {
    @ObservedObject var model: WorkbenchChatContent
    var width: CGFloat = 380
    @State private var open: Set<String> = []

    private var p: KitPalette { Theme.palette }

    var body: some View {
        let history = ChatToolHistory(model.transcript)
        VStack(spacing: 0) {
            header(history)
            if history.entries.isEmpty {
                Text("No tool calls yet. Each call shows here as it runs.")
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm))
                    .foregroundStyle(p.textMuted.color)
                    .padding(KitTokens.Space.s6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: KitTokens.Space.s3) {
                        ForEach(history.entries) { entry in
                            ChatToolHistoryRow(entry: entry, open: open.contains(entry.id),
                                               toggle: { toggle(entry.id) },
                                               reveal: { if let id = entry.messageId { model.cursor = id } })
                        }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(KitTokens.Space.s5)
                }
                .defaultScrollAnchor(.top)
                .defaultScrollAnchor(.bottom, for: .sizeChanges)
            }
        }
        .frame(width: width)
        .frame(maxHeight: .infinity)
        .background(p.raised.color.opacity(0.5))
        .overlay(alignment: .leading) { Rectangle().fill(p.border.color).frame(width: 1) }
    }

    private func toggle(_ id: String) {
        if open.contains(id) { open.remove(id) } else { open.insert(id) }
    }

    private func header(_ history: ChatToolHistory) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
            Image(systemName: "wrench.and.screwdriver.fill")
                .font(.system(size: 11))
                .foregroundStyle(WorkbenchStyle.roleColor("tool"))
            Text("Tool calls")
                .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .semibold))
                .foregroundStyle(p.text.color)
                .lineLimit(1)
                .fixedSize()
            CountPill(count: history.entries.count)
            if history.largeCount > 0 {
                WorkbenchTag(text: "\(history.largeCount) large", color: p.bad.color)
                    .help("Results over \(ChatToolHistory.sizeText(ChatToolHistory.largeResult))")
            }
            Spacer(minLength: KitTokens.Space.s3)
            Text(ChatToolHistory.sizeText(history.totalResultSize))
                .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                .foregroundStyle(p.textFaint.color)
                .help("All results together")
            Button { _ = model.perform("lucaChat.toolHistory") } label: {
                HStack(spacing: KitTokens.Space.s2) {
                    Image(systemName: "xmark").font(WorkbenchStyle.caption()).foregroundStyle(p.textFaint.color)
                    BoundKey(action: "lucaChat.toolHistory", tint: p.textFaint.color, withKeysView: true)
                }
            }
            .buttonStyle(.plain)
            .help("Close the tool call history")
        }
        .padding(.horizontal, KitTokens.Space.s5)
        .padding(.vertical, KitTokens.Space.s4)
        .overlay(alignment: .bottom) { Rectangle().fill(p.border.color).frame(height: 1) }
    }
}

private struct ChatToolHistoryRow: View {
    let entry: ChatToolHistory.Entry
    let open: Bool
    let toggle: () -> Void
    let reveal: () -> Void

    private var p: KitPalette { Theme.palette }

    var body: some View {
        let tool = entry.tool
        let state = WorkbenchStyle.toolStateColor(tool.status)
        let edge = entry.isLarge ? p.bad.color : state
        VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                Image(systemName: open ? "chevron.down" : "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(p.textFaint.color)
                if tool.status == "running" { ProgressView().controlSize(.mini) }
                else {
                    Image(systemName: tool.status == "failed" ? "xmark.circle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(state)
                }
                Text(tool.name)
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs, weight: .semibold))
                    .foregroundStyle(WorkbenchStyle.roleColor("tool"))
                    .lineLimit(1)
                Spacer(minLength: KitTokens.Space.s2)
                if tool.resultText != nil {
                    Text(ChatToolHistory.sizeText(entry.resultSize))
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: entry.isLarge ? .bold : .regular).monospacedDigit())
                        .foregroundStyle(entry.isLarge ? p.bad.color : p.textFaint.color)
                }
                if let ms = tool.ms {
                    Text(ms < 1000 ? "\(ms) ms" : String(format: "%.1f s", Double(ms) / 1000))
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs).monospacedDigit())
                        .foregroundStyle(p.textFaint.color)
                }
            }
            if let purpose = tool.purpose {
                Text(purpose)
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                    .foregroundStyle(p.textMuted.color)
                    .lineLimit(open ? 4 : 1)
            }
            if open { details(tool) }
        }
        .padding(.horizontal, KitTokens.Space.s4)
        .padding(.vertical, KitTokens.Space.s3)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(entry.isLarge ? p.bad.color.opacity(0.10) : p.inset.color))
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.md).stroke(entry.isLarge ? p.bad.color.opacity(0.6) : p.border.color, lineWidth: 1))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: KitTokens.Radius.md, bottomLeadingRadius: KitTokens.Radius.md)
                .fill(edge)
                .frame(width: 3)
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: toggle)
    }

    @ViewBuilder
    private func details(_ tool: WorkbenchChatTool) -> some View {
        HStack(spacing: KitTokens.Space.s4) {
            Text("turn \(entry.turn)")
                .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs))
                .foregroundStyle(p.textFaint.color)
            if entry.messageId != nil {
                link("show in chat", action: reveal)
            }
            if let result = tool.resultText, !result.isEmpty {
                link(entry.resultSize > result.count ? "copy shown part" : "copy result") {
                    copy(result, "Copied \(ChatToolHistory.sizeText(result.count)) of the result")
                }
            }
            link("copy args") { copy(tool.argsText, "Copied the arguments") }
        }
        if !tool.argsText.isEmpty, tool.argsText != "{}" {
            clipped(tool.argsText, total: tool.argsText.count, color: p.textMuted.color)
        }
        if let result = tool.resultText, !result.isEmpty {
            clipped(result, total: entry.resultSize, color: tool.status == "failed" ? p.bad.color : p.textBody.color)
        }
    }

    /// At most `previewLimit` characters, then a line saying how much of
    /// `total` (the whole text, which the host may have clipped) is left out.
    private func clipped(_ text: String, total: Int, color: Color) -> some View {
        let cut = ChatToolHistory.preview(text, total: total)
        return VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
            Text(cut.text)
                .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                .foregroundStyle(color)
                .textSelection(.enabled)
                .lineLimit(24)
            if cut.hidden > 0 {
                Text("… \(ChatToolHistory.sizeText(cut.hidden)) more not shown")
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold))
                    .foregroundStyle(p.textFaint.color)
            }
        }
        .padding(KitTokens.Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.sm).fill(p.surface.color.opacity(0.6)))
    }

    private func link(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold)).foregroundStyle(p.accent.color)
        }
        .buttonStyle(.plain)
    }

    private func copy(_ text: String, _ note: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        Shell.shared.flash(note)
    }
}
