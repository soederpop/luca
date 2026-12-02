import SwiftUI
import MarkdownUI

/// What a person did with a card.
enum ChatCardReply {
    case send(action: String, values: [String: [String]])
    case skip
}

/// Cards in a chat tile: an `askUser` question at its tool call, and the
/// cards pinned over the message box. The host owns every card
/// (`src/workbench/cards.ts`); the tile draws the blocks and posts the
/// answer. `a` answers the card that waits from the palette, `:answer
/// <text>` from the command line, `:skip` skips it.
extension WorkbenchChatContent {
    /// The card a tool call waits on, else the first pinned card that takes input.
    var waitingCard: WorkbenchChatCard? {
        transcript.live?.tools.last { $0.card?.waits == true }?.card
            ?? pinnedCards.first { card in card.isLive && card.blocks.contains { $0.isField || $0.type == "buttons" } }
    }

    /// A `chat-card` or `chat-card-removed` frame of this conversation.
    func takeCard(_ frame: WorkbenchEvent) {
        if frame.type == "chat-card-removed" {
            pinnedCards.removeAll { $0.id == frame.cardId }
        } else if let card = frame.card {
            if let i = pinnedCards.firstIndex(where: { $0.id == card.id }) { pinnedCards[i] = card } else { pinnedCards.append(card) }
        }
    }

    func reply(_ card: WorkbenchChatCard, _ reply: ChatCardReply) {
        switch reply {
        case .send(let action, let values): postCard(cardId: card.id, action: action, values: values)
        case .skip: postCard(cardId: card.id, cancel: true)
        }
    }

    /// `:answer <text>`: the host reads the text against the waiting card.
    func answerCard(text: String) {
        guard waitingCard != nil else { return Shell.shared.flash("No card waits for an answer") }
        postCard(cardId: waitingCard?.id, text: text)
    }

    func skipCard() {
        guard let card = waitingCard, card.waits else { return Shell.shared.flash("No question to skip") }
        postCard(cardId: card.id, cancel: true)
    }

    private func postCard(cardId: String?, action: String? = nil, values: [String: [String]]? = nil, text: String? = nil, cancel: Bool? = nil) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        let assistant = assistant, id = conversationId
        Task {
            do {
                let answer = try await host.answerChatCard(assistant: assistant, conversationId: id, cardId: cardId, action: action, values: values, text: text, cancel: cancel)
                if answer.ok != true { Shell.shared.flash(answer.error ?? "The card did not take the answer") }
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    // MARK: The keyboard's way: the palette, one field after the other

    /// `a`: answer the waiting card without the mouse. Each field is one
    /// palette step, then the card's buttons when it has more than one.
    func answerFromPalette() {
        guard let card = waitingCard else { return Shell.shared.flash("No card waits for an answer") }
        paletteStep(card, ChatCardForm(card), card.blocks.filter(\.isField)[...])
    }

    private func paletteStep(_ card: WorkbenchChatCard, _ form: ChatCardForm, _ fields: ArraySlice<WorkbenchChatCard.Block>) {
        // The palette is still closing when a row's action runs: open the next one a turn later.
        let next: (ChatCardForm, ArraySlice<WorkbenchChatCard.Block>) -> Void = { [weak self] form, rest in
            DispatchQueue.main.async { self?.paletteStep(card, form, rest) }
        }
        guard let block = fields.first, let id = block.id else { return paletteFinish(card, form) }
        let rest = fields.dropFirst()
        let title = block.label ?? card.title ?? "Answer"
        if block.type == "input" {
            PaletteController.shared.ask(title, initial: form.texts[id] ?? "", secret: block.secret == true) { text in
                var form = form
                form.texts[id] = text
                next(form, rest)
            }
            return
        }
        let multiple = block.multiple == true
        var rows: [PaletteChoice] = []
        if multiple {
            let count = form.values(card)[id]?.count ?? 0
            rows.append(PaletteChoice(title: "Done", detail: "\(count) picked") { next(form, rest) })
        }
        for option in block.options ?? [] {
            let mark = multiple ? (form.isPicked(block, option.value) ? "✓ " : "  ") : ""
            let detail = [option.recommended == true ? "recommended" : nil, option.detail].compactMap { $0 }.joined(separator: " · ")
            rows.append(PaletteChoice(title: mark + option.label, detail: detail) {
                var form = form
                form.pick(block, option.value)
                // A multiple choice stays up until Done.
                next(form, multiple ? fields : rest)
            })
        }
        if block.other == true {
            rows.append(PaletteChoice(title: "Type another answer…", detail: form.texts["\(id).other"] ?? "") {
                DispatchQueue.main.async {
                    PaletteController.shared.ask(title, initial: form.texts["\(id).other"] ?? "") { text in
                        var form = form
                        if !multiple { form.clearPicks(block) }
                        form.texts["\(id).other"] = text
                        next(form, multiple ? fields : rest)
                    }
                }
            })
        }
        if card.waits {
            rows.append(PaletteChoice(title: "Skip the question", detail: "the assistant goes on without an answer") { [weak self] in self?.reply(card, .skip) })
        }
        PaletteController.shared.choose(title, rows)
    }

    private func paletteFinish(_ card: WorkbenchChatCard, _ form: ChatCardForm) {
        let buttons = card.blocks.flatMap { $0.buttons ?? [] }
        let values = form.values(card)
        guard buttons.count > 1 else { return reply(card, .send(action: buttons.first?.value ?? "submit", values: values)) }
        var rows = buttons.map { button in
            PaletteChoice(title: button.label, detail: "") { [weak self] in self?.reply(card, .send(action: button.value, values: values)) }
        }
        if card.waits {
            rows.append(PaletteChoice(title: "Skip the question", detail: "the assistant goes on without an answer") { [weak self] in self?.reply(card, .skip) })
        }
        PaletteController.shared.choose(card.title ?? "Answer", rows)
    }
}

/// One card, block by block. A live card's fields and buttons take input;
/// a settled one is what the host left of it: its text and the answer line.
struct ChatCardView: View {
    let card: WorkbenchChatCard
    let reply: (ChatCardReply) -> Void
    @State private var form: ChatCardForm
    @ObservedObject private var zoom = ZoomSettings.shared

    init(card: WorkbenchChatCard, reply: @escaping (ChatCardReply) -> Void) {
        self.card = card
        self.reply = reply
        _form = State(initialValue: ChatCardForm(card))
    }

    private var p: KitPalette { Theme.palette }
    private var tint: Color { card.waits ? p.accent.color : p.border.color }
    /// Enter in a field sends only a card whose button is the plain Send.
    private var sendsOnEnter: Bool { card.blocks.contains { ($0.buttons ?? []).contains { $0.value == "submit" } } }

    /// `filled` is the form as just changed: a `@State` write is not read back in the same turn.
    private func send(_ action: String = "submit", _ filled: ChatCardForm? = nil) {
        reply(.send(action: action, values: (filled ?? form).values(card)))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: KitTokens.Space.s4) {
            if card.chip != nil || card.waits {
                HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                    if let chip = card.chip { WorkbenchTag(text: chip, color: p.accent.color) }
                    Spacer(minLength: KitTokens.Space.s4)
                    if card.waits {
                        BoundKey(action: "lucaChat.answer", tint: p.accent.color, withKeysView: true)
                        Button { reply(.skip) } label: {
                            Text("skip").font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold)).foregroundStyle(p.textMuted.color)
                        }
                        .buttonStyle(.plain)
                        .help("Skip the question: the assistant goes on without an answer")
                    }
                }
            }
            if let title = card.title, !title.isEmpty {
                Text(title)
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.md * zoom.level(.chats), weight: .semibold))
                    .foregroundStyle(p.text.color)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(Array(card.blocks.enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
        }
        .padding(.horizontal, KitTokens.Space.s5)
        .padding(.vertical, KitTokens.Space.s4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.inset.color))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: KitTokens.Radius.md, bottomLeadingRadius: KitTokens.Radius.md)
                .fill(tint)
                .frame(width: 3)
        }
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.md).stroke(card.waits ? p.accent.color.opacity(0.5) : p.border.color, lineWidth: 1))
    }

    @ViewBuilder
    private func blockView(_ block: WorkbenchChatCard.Block) -> some View {
        switch block.type {
        case "text":
            Markdown(block.text ?? "").tilesMarkdown(zoom: zoom.level(.chats)).textSelection(.enabled)
        case "fields":
            VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                ForEach(Array((block.rows ?? []).enumerated()), id: \.offset) { _, row in
                    HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
                        Text(row.label).foregroundStyle(p.textMuted.color).frame(minWidth: 96, alignment: .leading)
                        Text(row.value).foregroundStyle(p.textBody.color).textSelection(.enabled)
                    }
                    .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm))
                }
            }
        case "status":
            let color = WorkbenchStyle.toneColor(block.tone ?? "info") ?? p.info.color
            VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                    Circle().fill(color).frame(width: 7, height: 7)
                    Text(block.text ?? "")
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .medium))
                        .foregroundStyle(block.tone == "muted" ? p.textMuted.color : p.textBody.color)
                        .textSelection(.enabled)
                }
                if let progress = block.progress { ProgressView(value: min(max(progress, 0), 1)).tint(color) }
            }
        case "choice" where card.isLive:
            choice(block)
        case "input" where card.isLive:
            input(block)
        case "buttons" where card.isLive:
            HStack(spacing: KitTokens.Space.s3) {
                ForEach(Array((block.buttons ?? []).enumerated()), id: \.offset) { _, button in
                    let color = WorkbenchStyle.toneColor(button.tone ?? "accent") ?? p.accent.color
                    Button { send(button.value) } label: {
                        Text(button.label)
                            .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .semibold))
                            .foregroundStyle(color)
                            .padding(.horizontal, KitTokens.Space.s5)
                            .padding(.vertical, KitTokens.Space.s2)
                            .background(Capsule().fill(color.opacity(0.14)))
                            .overlay(Capsule().stroke(color.opacity(0.4), lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }
        default:
            EmptyView()
        }
    }

    private func choice(_ block: WorkbenchChatCard.Block) -> some View {
        let multiple = block.multiple == true
        return VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
            if let label = block.label { fieldLabel(label) }
            ForEach(Array((block.options ?? []).enumerated()), id: \.offset) { index, option in
                let on = form.isPicked(block, option.value)
                Button {
                    var next = form
                    next.pick(block, option.value)
                    form = next
                    if block.submit == true, !multiple { send("submit", next) }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                        if multiple {
                            Image(systemName: on ? "checkmark.square.fill" : "square").foregroundStyle(on ? p.accent.color : p.textFaint.color)
                        } else {
                            // The number `:answer <n>` takes.
                            Text("\(index + 1)").font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(p.textFaint.color)
                        }
                        VStack(alignment: .leading, spacing: KitTokens.Space.s1) {
                            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s3) {
                                Text(option.label).font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .semibold)).foregroundStyle(p.text.color)
                                if option.recommended == true { WorkbenchTag(text: "recommended", color: p.good.color) }
                            }
                            if let detail = option.detail {
                                Text(detail).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs)).foregroundStyle(p.textMuted.color)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, KitTokens.Space.s4)
                    .padding(.vertical, KitTokens.Space.s3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(on ? p.accent.color.opacity(0.12) : p.raised.color))
                    .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.md).stroke(on ? p.accent.color.opacity(0.6) : p.border.color, lineWidth: 1))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            if block.other == true, let id = block.id {
                field("Or type your own answer", key: "\(id).other", secret: false, multiline: false) { form in
                    if !multiple { form.clearPicks(block) }
                }
            }
        }
    }

    private func input(_ block: WorkbenchChatCard.Block) -> some View {
        VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
            if let label = block.label { fieldLabel(label) }
            if let id = block.id {
                field(block.placeholder ?? "", key: id, secret: block.secret == true, multiline: block.multiline == true) { _ in }
            }
        }
    }

    private func fieldLabel(_ text: String) -> some View {
        Text(text).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold)).foregroundStyle(p.textMuted.color)
    }

    /// A text field of the card. Enter sends the card when its button is the plain Send.
    private func field(_ prompt: String, key: String, secret: Bool, multiline: Bool, beforeSend: @escaping (inout ChatCardForm) -> Void) -> some View {
        let text = Binding(get: { form.texts[key] ?? "" }, set: { form.texts[key] = $0 })
        let submit = {
            guard sendsOnEnter, !(form.texts[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            var next = form
            beforeSend(&next)
            form = next
            send("submit", next)
        }
        return Group {
            if secret {
                SecureField(prompt, text: text).onSubmit(submit)
            } else {
                TextField(prompt, text: text, axis: multiline ? .vertical : .horizontal)
                    .lineLimit(multiline ? 1...6 : 1...1)
                    .onSubmit(submit)
            }
        }
        .textFieldStyle(.plain)
        .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm))
        .foregroundStyle(p.text.color)
        .padding(.horizontal, KitTokens.Space.s4)
        .padding(.vertical, KitTokens.Space.s3)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.surface.color))
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.md).stroke(p.border.color, lineWidth: 1))
    }
}
