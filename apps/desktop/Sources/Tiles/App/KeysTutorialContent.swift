import SwiftUI

/// `app://desktop/keys`: learn the keys by pressing them. The last card of
/// the first-time-user guide opens it ("Learn the keys"), and so does
/// `:learn-keys`.
///
/// The lessons are `KeysLessons` (pure). `Shell.perform` reports every
/// action it runs (`KeysTutorialContent.saw`), and the current step moves on
/// when its action fires, so a step counts the action and never a literal
/// key. Every step has a Skip button, and the end offers simple mode for a
/// person who would rather use the mouse.
///
/// The place is kept for the life of the app, so closing the tile by
/// mistake and opening it again goes on where it was.
@MainActor
final class KeysTutorialContent: TileContent {
    static let kind = TileKind(id: "app-keys", label: "Learn the keys", glyph: "keyboard") { uri, owner in
        KeysTutorialContent(uri: uri, owner: owner)
    }

    static let address = TileURI.app("keys")

    /// The place, shared by every open tutorial tile, kept across reopens.
    private static var kept = KeysTutorialPlace()
    private static var live: [KeysTutorialContent] = []

    @Published private(set) var place: KeysTutorialPlace
    /// Said under the current step after a press that had the right letters
    /// in the wrong case (`Space p` for `Space P`). Cleared when the step moves.
    @Published private(set) var slip: String?
    private static var keptSlip: String?

    /// The workspace in view is organized: tiles never cover each other.
    static var organized: Bool { Shell.shared.workspace.mode == .organized }

    init(uri: TileURI, owner: String) {
        place = Self.kept
        slip = Self.keptSlip
        super.init(kindId: Self.kind.id, uri: uri, owner: owner, title: "Learn the keys")
        updateState()
    }

    override func makeBody() -> AnyView { AnyView(KeysTutorialView(model: self)) }

    override func start() {
        Self.live.append(self)
        // The workspace may already be organized: skip that step.
        var next = Self.kept
        next.settle(organized: Self.organized)
        if next != Self.kept { Self.set(next) }
    }
    override func stop() { Self.live.removeAll { $0 === self } }

    /// True when a tutorial tile has focus.
    static var hasFocus: Bool {
        guard let focused = Shell.shared.focusedTile?.content else { return false }
        return live.contains { $0 === focused }
    }

    /// `Shell.perform` ran an action. `wasHere`: a tutorial had focus
    /// before it.
    static func saw(_ action: String, wasHere: Bool) {
        guard !live.isEmpty else { return }
        var next = kept
        guard next.saw(action, wasHere: wasHere, isHere: hasFocus, organized: organized) else {
            noteSlip(action)
            return
        }
        set(next)
    }

    /// The press did not count. If it was the step's key in the wrong case,
    /// say so, or the person waits on a step that never moves.
    private static func noteSlip(_ action: String) {
        guard let at = kept.position() else { return }
        let step = KeysLessons.all[at.lesson].steps[at.step]
        let map = KeymapStore.shared.map
        guard let hint = KeysCaseSlip.hint(seen: action, step: step, keys: { map.binding(for: $0)?.keys }) else { return }
        keptSlip = hint
        for tile in live { tile.slip = hint }
    }

    static func set(_ next: KeysTutorialPlace) {
        kept = next
        keptSlip = nil
        for tile in live { tile.place = next; tile.slip = nil; tile.updateState() }
    }

    func skip() { var next = place; next.skip(); next.settle(organized: Self.organized); Self.set(next) }
    func back() { var next = place; next.saw(KeysTutorialPlace.back, wasHere: true, isHere: true); Self.set(next) }
    func restart() { Self.set(KeysTutorialPlace()) }

    private func updateState() {
        let total = KeysLessons.all.flatMap(\.steps).count
        stateLabel = place.finished() ? "done" : "\(place.step)/\(total)"
    }

    /// The tile's own keys only mark the action; `saw` moves the place, so
    /// a key and a click do the same thing.
    override func perform(_ action: String) -> Bool {
        [KeysTutorialPlace.next, KeysTutorialPlace.back, KeysTutorialPlace.restart].contains(action)
    }
}

struct KeysTutorialView: View {
    @ObservedObject var model: KeysTutorialContent
    @EnvironmentObject private var keymap: KeymapStore

    private var p: KitPalette { Theme.palette }
    private var tone: Color { Theme.kindColor("app-keys") }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.section) {
                header
                modifierCard
                if let at = model.place.position() {
                    lesson(at.lesson, step: at.step)
                } else {
                    finished
                }
                outline
            }
            .padding(WorkbenchStyle.Gap.page)
            .frame(maxWidth: 820, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(p.surface.color)
    }

    private var header: some View {
        HStack(alignment: .center, spacing: WorkbenchStyle.Gap.card) {
            ThingGlyph(symbol: "keyboard", color: tone, size: 52)
            VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                Text("Learn the keys").font(WorkbenchStyle.title).foregroundStyle(p.text.color)
                Text("About five minutes. Press the keys for real: each step moves on when you do it.")
                    .font(WorkbenchStyle.body).foregroundStyle(p.textMuted.color)
            }
        }
    }

    /// What `⌥` means, in words. Most people have never seen the symbol.
    private var modifierCard: some View {
        WorkbenchCard(tint: tone) {
            HStack(alignment: .center, spacing: WorkbenchStyle.Gap.row) {
                KeyCap(keymap.map.modSymbol, tint: tone)
                Text("is the \(keymap.map.modName) key, at the bottom left of the keyboard. Hold it down like Shift, then press the other key.")
                    .font(WorkbenchStyle.body).foregroundStyle(p.textBody.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func lesson(_ index: Int, step current: Int) -> some View {
        let lesson = KeysLessons.all[index]
        return WorkbenchCard {
            VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.row) {
                Text("Lesson \(index + 1) of \(KeysLessons.all.count)")
                    .font(WorkbenchStyle.caption()).foregroundStyle(tone)
                Text(lesson.title).font(WorkbenchStyle.heading).foregroundStyle(p.text.color)
                Text(lesson.why).font(WorkbenchStyle.body).foregroundStyle(p.textBody.color)
                    .fixedSize(horizontal: false, vertical: true)
                ForEach(Array(lesson.steps.enumerated()), id: \.offset) { offset, step in
                    stepRow(step, state: offset < current ? .done : offset == current ? .now : .later)
                }
                HStack(spacing: WorkbenchStyle.Gap.card) {
                    Button { model.skip() } label: { pill("Skip this step", filled: false) }.buttonStyle(.plain)
                    BoundKey(action: KeysTutorialPlace.next)
                    if model.place.step > 0 {
                        Button { model.back() } label: { pill("Back", filled: false) }.buttonStyle(.plain)
                        BoundKey(action: KeysTutorialPlace.back)
                    }
                }
                .padding(.top, KitTokens.Space.s3)
            }
        }
    }

    private enum StepState { case done, now, later }

    private func stepRow(_ step: KeysLessonStep, state: StepState) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: WorkbenchStyle.Gap.row) {
            Image(systemName: state == .done ? "checkmark.circle.fill" : state == .now ? "arrow.right.circle.fill" : "circle")
                .foregroundStyle(state == .done ? p.good.color : state == .now ? tone : p.textFaint.color)
            VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
                    Text(step.say)
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.md, weight: state == .now ? .semibold : .regular))
                        .foregroundStyle(state == .later ? p.textMuted.color : p.text.color)
                        .fixedSize(horizontal: false, vertical: true)
                    let keys = step.shown.compactMap { keymap.map.keyLabel(for: $0) }
                    if !keys.isEmpty {
                        HStack(spacing: KitTokens.Space.s2) {
                            ForEach(keys, id: \.self) { KeyCap($0, tint: state == .now ? tone : nil) }
                        }
                    } else {
                        Text("no key bound").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
                    }
                }
                if state == .now, let note = step.note {
                    Text(note).font(WorkbenchStyle.meta).foregroundStyle(p.textMuted.color)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if state == .now, let slip = model.slip {
                    Text(slip).font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .semibold))
                        .foregroundStyle(p.warn.color)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private var finished: some View {
        WorkbenchCard(tint: p.good.color) {
            VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.row) {
                Text("That is the whole start").font(WorkbenchStyle.heading).foregroundStyle(p.text.color)
                Text("You do not need more keys than these. When you want one, the keys list and the command line find it for you.")
                    .font(WorkbenchStyle.body).foregroundStyle(p.textBody.color)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Rather use the mouse? Simple mode is one chat and its canvas, with no keys to learn. Leave it from its bar at the bottom.")
                    .font(WorkbenchStyle.body).foregroundStyle(p.textBody.color)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: WorkbenchStyle.Gap.card) {
                    Button { Shell.shared.perform("app.simple", count: nil) } label: { pill("Use simple mode", filled: true) }.buttonStyle(.plain)
                    Button { model.restart() } label: { pill("Start over", filled: false) }.buttonStyle(.plain)
                    BoundKey(action: KeysTutorialPlace.restart)
                }
            }
        }
    }

    /// Every lesson, so a person sees how much is left.
    private var outline: some View {
        let at = model.place.position()?.lesson ?? KeysLessons.all.count
        return VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
            ForEach(Array(KeysLessons.all.enumerated()), id: \.offset) { index, lesson in
                HStack(spacing: KitTokens.Space.s4) {
                    Image(systemName: index < at ? "checkmark" : "circle")
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold))
                        .foregroundStyle(index < at ? p.good.color : p.textFaint.color)
                        .frame(width: 14)
                    Text(lesson.title)
                        .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: index == at ? .semibold : .regular))
                        .foregroundStyle(index == at ? p.text.color : p.textMuted.color)
                }
            }
        }
    }

    private func pill(_ text: String, filled: Bool) -> some View {
        Text(text)
            .font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .semibold))
            .foregroundStyle(filled ? p.accentOn.color : tone)
            .padding(.horizontal, KitTokens.Space.s5)
            .padding(.vertical, KitTokens.Space.s3)
            .background(Capsule().fill(filled ? tone : Color.clear))
            .overlay(Capsule().stroke(tone))
    }
}
