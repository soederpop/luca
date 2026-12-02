import XCTest
@testable import LucaDesktop

/// The keys tutorial's step rules: a step moves on by action, never by key.
final class KeysLessonsTests: XCTestCase {
    private let lessons = [
        KeysLesson(title: "a", why: "", steps: [
            KeysLessonStep(say: "show keys", action: "keys.toggle", accepts: ["keys.toggle", "keys.toggle.anywhere"]),
            KeysLessonStep(say: "come back", action: "layout.focus.left", accepts: ["layout.focus.left", "layout.focus.right"], focus: .endsHere),
        ]),
        KeysLesson(title: "b", why: "", steps: [
            KeysLessonStep(say: "close another", action: "layout.close", focus: .fromElsewhere),
        ]),
    ]

    func testTheStepsActionMovesOnAndOthersDoNot() {
        var place = KeysTutorialPlace()
        XCTAssertFalse(place.saw("palette.open", wasHere: true, isHere: true, in: lessons))
        XCTAssertEqual(place.step, 0)
        XCTAssertTrue(place.saw("keys.toggle.anywhere", wasHere: true, isHere: true, in: lessons))
        XCTAssertEqual(place.step, 1)
    }

    func testFocusRules() {
        var place = KeysTutorialPlace(step: 1)
        // Moving away does not count for "come back".
        XCTAssertFalse(place.saw("layout.focus.right", wasHere: true, isHere: false, in: lessons))
        XCTAssertTrue(place.saw("layout.focus.left", wasHere: false, isHere: true, in: lessons))
        // Closing the tutorial itself does not count.
        XCTAssertFalse(place.saw("layout.close", wasHere: true, isHere: false, in: lessons))
        XCTAssertTrue(place.saw("layout.close", wasHere: false, isHere: true, in: lessons))
        XCTAssertTrue(place.finished(in: lessons))
        XCTAssertNil(place.position(in: lessons))
    }

    func testEnterSkipsOnlyWithTheTutorialInFocusAndBackAndRestart() {
        var place = KeysTutorialPlace()
        XCTAssertFalse(place.saw(KeysTutorialPlace.next, wasHere: false, isHere: false, in: lessons))
        XCTAssertTrue(place.saw(KeysTutorialPlace.next, wasHere: true, isHere: true, in: lessons))
        XCTAssertTrue(place.position(in: lessons)! == (0, 1))
        place.skip(in: lessons)
        XCTAssertTrue(place.position(in: lessons)! == (1, 0))
        XCTAssertTrue(place.saw(KeysTutorialPlace.back, wasHere: false, isHere: false, in: lessons))
        XCTAssertEqual(place.step, 1)
        XCTAssertTrue(place.saw(KeysTutorialPlace.restart, wasHere: false, isHere: false, in: lessons))
        XCTAssertEqual(place.step, 0)
        XCTAssertFalse(place.saw(KeysTutorialPlace.back, wasHere: true, isHere: true, in: lessons))
    }

    /// Every action a lesson names, and the tutorial's own, has a key in the
    /// default keymap, so no step shows "no key bound" out of the box.
    func testEveryLessonActionIsBound() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        let actions = KeysLessons.all.flatMap(\.steps).flatMap { [$0.action] + $0.counted }
            + [KeysTutorialPlace.next, KeysTutorialPlace.back, KeysTutorialPlace.restart]
        for action in Set(actions) {
            XCTAssertNotNil(map.keyLabel(for: action), "\(action) has no key")
        }
    }

    func testModNameSaysWhichKey() {
        XCTAssertEqual(ModKey.leftOption.name, "left Option")
        XCTAssertEqual(Keymap.merged(defaults: DefaultKeymap.file, user: nil).modName, "left Option")
    }
}

/// The "side by side" step: done by the action, or skipped when the
/// workspace is already organized.
final class KeysLessonsOrganizedTests: XCTestCase {
    private let lessons = [
        KeysLesson(title: "a", why: "", steps: [
            KeysLessonStep(say: "organize", action: "layout.mode.toggle", untilOrganized: true),
            KeysLessonStep(say: "projects", action: "projects.open"),
        ]),
    ]

    func testAlreadyOrganizedSkipsIt() {
        var place = KeysTutorialPlace()
        place.settle(organized: true, in: lessons)
        XCTAssertEqual(place.step, 1)
    }

    func testTogglingIntoFreeModeDoesNotCount() {
        var place = KeysTutorialPlace()
        XCTAssertFalse(place.saw("layout.mode.toggle", wasHere: true, isHere: true, organized: false, in: lessons))
        XCTAssertTrue(place.saw("layout.mode.toggle", wasHere: true, isHere: true, organized: true, in: lessons))
        XCTAssertEqual(place.step, 1)
    }

    /// Going organized some other way (`:mode organized`) also moves on.
    func testAnyActionThatLeavesItOrganizedSettles() {
        var place = KeysTutorialPlace()
        XCTAssertTrue(place.saw("command.open", wasHere: true, isHere: true, organized: true, in: lessons))
        XCTAssertEqual(place.step, 1)
    }
}

final class KeysLessonsFocusTests: XCTestCase {
    func testLeavesHereNeedsFocusToMoveAway() {
        let lessons = [KeysLesson(title: "a", why: "", steps: [
            KeysLessonStep(say: "go", action: "layout.focus.left", accepts: KeysLessons.arrows, focus: .leavesHere, showsEvery: true),
        ])]
        var place = KeysTutorialPlace()
        XCTAssertFalse(place.saw("layout.focus.up", wasHere: false, isHere: false, in: lessons))
        XCTAssertFalse(place.saw("layout.focus.up", wasHere: true, isHere: true, in: lessons))
        XCTAssertTrue(place.saw("layout.focus.up", wasHere: true, isHere: false, in: lessons))
        XCTAssertEqual(lessons[0].steps[0].shown, KeysLessons.arrows)
    }

    func testWrongCaseLetterGetsAHint() {
        let keys: [String: KeySequence] = [
            "projects.open": KeySequence(spec: "Space P")!,
            "palette.projects": KeySequence(spec: "Space p")!,
            "palette.open": KeySequence(spec: "Space Space")!,
        ]
        let step = KeysLessonStep(say: "open projects", action: "projects.open")
        let hint = KeysCaseSlip.hint(seen: "palette.projects", step: step, keys: { keys[$0] })
        XCTAssertEqual(hint, "That was a lowercase p. Uppercase and lowercase letters are different keys. Try again with a capital P (hold Shift).")
        XCTAssertNil(KeysCaseSlip.hint(seen: "palette.open", step: step, keys: { keys[$0] }))
        XCTAssertNil(KeysCaseSlip.hint(seen: "projects.open", step: step, keys: { keys[$0] }))
        // Named keys and symbols are not case slips.
        XCTAssertFalse(KeysCaseSlip.isSlip(pressed: KeySequence(spec: "Shift-Space")!, wanted: KeySequence(spec: "Space")!))
    }
}
