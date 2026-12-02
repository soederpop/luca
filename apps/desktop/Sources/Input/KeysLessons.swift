import Foundation

/// The keys tutorial (`app://desktop/keys`) as data: lessons, their steps,
/// and the place a learner is at. Pure, so the step rules are tested
/// (`KeysLessonsTests`).
///
/// A step names action ids, never keys. The tile shows whatever key the
/// live keymap binds to the action, so a rebinding in `keymap.yml` changes
/// the lesson too, and a press counts by the action it fired.
struct KeysLessonStep: Equatable {
    /// Where focus must be for the action to count.
    enum Focus: Equatable {
        /// Anywhere.
        case any
        /// The action must start in another tile (closing a tile that is
        /// not the tutorial).
        case fromElsewhere
        /// The action must end with the tutorial in focus (coming back).
        case endsHere
        /// The action must take focus away from the tutorial.
        case leavesHere
    }

    /// What to do, in one sentence. The key is shown beside it.
    let say: String
    /// The action whose key the tile shows.
    let action: String
    /// Any of these counts. Defaults to `action`.
    var accepts: [String] = []
    var focus: Focus = .any
    /// One line more, shown under the step while it is current.
    var note: String? = nil
    /// Done once the workspace is organized (tiles side by side, never on
    /// top of each other), by this action or because it already was.
    var untilOrganized = false
    /// Show the key of every accepted action, not only `action`'s: the
    /// four arrows, where the right one depends on the layout.
    var showsEvery = false

    /// The actions whose keys the tile shows.
    var shown: [String] { showsEvery ? counted : [action] }

    var counted: [String] { accepts.isEmpty ? [action] : accepts }
}

struct KeysLesson: Equatable {
    let title: String
    /// Why it matters, in a sentence or two.
    let why: String
    let steps: [KeysLessonStep]
}

/// Where the learner is. `step` indexes into all steps of all lessons.
struct KeysTutorialPlace: Equatable {
    var step = 0

    /// The tutorial's own Enter: confirm a reading step, or skip a step.
    static let next = "keysTutorial.next"
    static let back = "keysTutorial.back"
    static let restart = "keysTutorial.restart"

    /// An action fired. `wasHere` is true when the tutorial had focus
    /// before it, `isHere` after it. True when the place changed.
    @discardableResult
    mutating func saw(_ action: String, wasHere: Bool, isHere: Bool, organized: Bool = false, in lessons: [KeysLesson] = KeysLessons.all) -> Bool {
        let before = step
        defer { settle(organized: organized, in: lessons) }
        return move(action, wasHere: wasHere, isHere: isHere, organized: organized, in: lessons) || settles(organized: organized, from: before, in: lessons)
    }

    /// Step past every current step that is already true: an
    /// `untilOrganized` step while the workspace is organized.
    mutating func settle(organized: Bool, in lessons: [KeysLesson] = KeysLessons.all) {
        let steps = lessons.flatMap(\.steps)
        while organized, step < steps.count, steps[step].untilOrganized { step += 1 }
    }

    private func settles(organized: Bool, from before: Int, in lessons: [KeysLesson]) -> Bool {
        var copy = self
        copy.settle(organized: organized, in: lessons)
        return copy.step != before
    }

    private mutating func move(_ action: String, wasHere: Bool, isHere: Bool, organized: Bool, in lessons: [KeysLesson]) -> Bool {
        let steps = lessons.flatMap(\.steps)
        switch action {
        case Self.restart:
            let changed = step != 0
            step = 0
            return changed
        case Self.back:
            guard step > 0 else { return false }
            step -= 1
            return true
        case Self.next:
            // Enter only works with the tutorial in focus, so it is always
            // a deliberate skip or confirm.
            guard wasHere, step < steps.count else { return false }
            step += 1
            return true
        default:
            guard step < steps.count else { return false }
            let current = steps[step]
            guard current.counted.contains(action), !current.untilOrganized || organized else { return false }
            switch current.focus {
            case .any: break
            case .fromElsewhere: guard !wasHere else { return false }
            case .endsHere: guard isHere else { return false }
            case .leavesHere: guard wasHere, !isHere else { return false }
            }
            step += 1
            return true
        }
    }

    /// Skip the step (the tile's button). Same as Enter.
    mutating func skip(in lessons: [KeysLesson] = KeysLessons.all) {
        step = min(step + 1, lessons.flatMap(\.steps).count)
    }

    func finished(in lessons: [KeysLesson] = KeysLessons.all) -> Bool {
        step >= lessons.flatMap(\.steps).count
    }

    /// The lesson and the step inside it, or nil when finished.
    func position(in lessons: [KeysLesson] = KeysLessons.all) -> (lesson: Int, step: Int)? {
        var left = step
        for (index, lesson) in lessons.enumerated() {
            if left < lesson.steps.count { return (index, left) }
            left -= lesson.steps.count
        }
        return nil
    }
}

/// A press that hit the right letters with the wrong case: `Space p` when
/// the step wants `Space P`. The keys are case-sensitive, and a new person
/// does not expect that, so the tutorial says so instead of waiting.
enum KeysCaseSlip {
    /// True when `pressed` and `wanted` are the same keys except that at
    /// least one letter differs only by Shift.
    static func isSlip(pressed: KeySequence, wanted: KeySequence) -> Bool {
        guard pressed.strokes.count == wanted.strokes.count, pressed != wanted else { return false }
        return zip(pressed.strokes, wanted.strokes).allSatisfy { a, b in
            guard a != b else { return true }
            var flipped = a
            flipped.shift.toggle()
            return flipped == b && a.key.count == 1 && a.key.first?.isLetter == true
        }
    }

    /// The hint for the step, or nil when `action` was not a case slip of
    /// any action the step counts. `keys` gives the bound keys of an action.
    static func hint(seen action: String, step: KeysLessonStep, keys: (String) -> KeySequence?) -> String? {
        guard let pressed = keys(action) else { return nil }
        for wanted in step.counted {
            guard let target = keys(wanted), isSlip(pressed: pressed, wanted: target) else { continue }
            guard let (got, want) = Array(zip(pressed.strokes, target.strokes)).last(where: { $0 != $1 }) else { continue }
            let said = want.shift ? "a capital \(want.key.uppercased()) (hold Shift)" : "a lowercase \(want.key)"
            let typed = got.shift ? "a capital \(got.key.uppercased())" : "a lowercase \(got.key)"
            return "That was \(typed). Uppercase and lowercase letters are different keys. Try again with \(said)."
        }
        return nil
    }
}

/// The lessons. Each one is a thing a person needs on their first day, in
/// the order they need it. Keep them short: the keys view (`?`) and the
/// palette hold the rest.
enum KeysLessons {
    static let arrows = ["layout.focus.left", "layout.focus.down", "layout.focus.up", "layout.focus.right"]

    static let all: [KeysLesson] = [
        KeysLesson(
            title: "Your safety net",
            why: "You do not have to remember keys. Two keys show you everything else.",
            steps: [
                KeysLessonStep(say: "Show the list of keys.", action: "keys.toggle", accepts: ["keys.toggle", "keys.toggle.anywhere"],
                               note: "The list on the right changes with the tile you are in. Press it again any time to hide it."),
                KeysLessonStep(say: "Open the command line. Type a word like \"theme\" to search, then press Esc to close it.", action: "command.open"),
            ]),
        KeysLesson(
            title: "Open things with Space",
            why: "Space starts a short sequence. Press Space, wait, and a list of what comes next appears at the bottom.",
            steps: [
                KeysLessonStep(say: "First, put tiles side by side, so a new one never covers this lesson.", action: "layout.mode.toggle",
                               note: "This workspace lets tiles float on top of each other. The same key switches back.", untilOrganized: true),
                KeysLessonStep(say: "Open the projects tile. It opens next to this one.", action: "projects.open",
                               note: "Capital letters mean Shift: Space, then Shift and P."),
            ]),
        KeysLesson(
            title: "Move between tiles",
            why: "The layout keys work everywhere, even while you type. h j k l are arrows: left, down, up, right.",
            steps: [
                KeysLessonStep(say: "Move back to this lesson.", action: "layout.focus.left", accepts: Self.arrows,
                               focus: .endsHere, note: "Pick the arrow that points toward this lesson.", showsEvery: true),
                KeysLessonStep(say: "Move to the projects tile.", action: "layout.focus.left", accepts: Self.arrows,
                               focus: .leavesHere, showsEvery: true),
                KeysLessonStep(say: "Come back here.", action: "layout.focus.left", accepts: Self.arrows,
                               focus: .endsHere, showsEvery: true),
                KeysLessonStep(say: "Make this tile fill the screen.", action: "layout.zoom"),
                KeysLessonStep(say: "Press it again to put it back.", action: "layout.zoom"),
            ]),
        KeysLesson(
            title: "Read a long tile",
            why: "These keys scroll the tile you are in.",
            steps: [
                KeysLessonStep(say: "Scroll down.", action: "tile.scroll.down"),
                KeysLessonStep(say: "Scroll up.", action: "tile.scroll.up"),
                KeysLessonStep(say: "Go to the end.", action: "tile.bottom"),
                KeysLessonStep(say: "Go back to the top: press g two times.", action: "tile.top"),
            ]),
        KeysLesson(
            title: "Typing, and keys",
            why: "A letter is a key until you are in a text box. Click a text box, or press i, to type. Esc gives the letters back to the keys. The status line at the bottom says which: NORMAL or INSERT.",
            steps: [
                KeysLessonStep(say: "In a terminal or a web page, Esc belongs to the page. This key gives the letters back.", action: "terminal.leave",
                               note: "Try it, or press Enter when you have read this."),
            ]),
        KeysLesson(
            title: "Close a tile",
            why: "Closing a tile never deletes anything. You can open it again.",
            steps: [
                KeysLessonStep(say: "Move to the projects tile, and close it.", action: "layout.close", focus: .fromElsewhere,
                               note: "Close it from that tile, not from this one."),
            ]),
    ]
}
