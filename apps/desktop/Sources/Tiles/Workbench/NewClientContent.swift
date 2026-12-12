import SwiftUI
import MarkdownUI

/// `luca://<project>/new-client?url=<spec>`: a new client class from an
/// OpenAPI spec. The host reads the spec and lists its calls; the person
/// picks which become methods, and the host writes `clients/<name>.ts`.
/// With no `url` the tile asks for one.
///
/// `j`/`k` move, `Enter` picks a call, `a` all that show, `A` its group,
/// `/` filters, `f` shows only the picked ones, `e` renames a method, `n`
/// names the client, `b` sets its base URL, `v` shows the code, `w` writes.
/// After the write the new client's workbench takes this tile's place.
@MainActor
final class NewClientContent: WorkbenchContent {
    static let kind = TileKind(id: "luca-new-client", label: "New client", glyph: "plus.circle") { uri, _ in
        NewClientContent(uri: uri)
    }

    nonisolated static func address(project: String, url: String?) -> TileURI {
        TileURI.luca(project: project, tool: "new-client", options: url.map { [.init(name: "url", value: $0)] } ?? [])
    }

    @Published private(set) var spec: WorkbenchAPISpec?
    @Published private(set) var error: String?
    @Published private(set) var loading = false
    @Published private(set) var picked: Set<String> = []
    /// Method names by call id, for the renamed ones.
    @Published private(set) var names: [String: String] = [:]
    @Published private(set) var name = ""
    @Published private(set) var baseURL = ""
    @Published private(set) var filter = ""
    @Published private(set) var onlyPicked = false
    /// The calls the list shows, kept so a long spec is not filtered on every draw.
    @Published private(set) var shown: [WorkbenchAPISpec.Call] = []
    @Published private(set) var cursor = 0
    /// The code view: nil shows the calls.
    @Published private(set) var preview: WorkbenchNewClient?
    @Published private(set) var working = false
    private var task: Task<Void, Never>?

    init(uri: TileURI) {
        super.init(kindId: Self.kind.id, uri: uri, title: "\(ProjectHub.shared.displayName(uri.authority)) new client")
    }

    override func makeBody() -> AnyView { AnyView(NewClientView(model: self)) }

    var url: String? { uri.option("url") }
    var focused: WorkbenchAPISpec.Call? { shown.indices.contains(cursor) ? shown[cursor] : nil }
    func methodName(_ call: WorkbenchAPISpec.Call) -> String { names[call.id] ?? call.name }

    /// The calls with every word of the filter somewhere in them. Pure, so it is tested.
    nonisolated static func matching(_ calls: [WorkbenchAPISpec.Call], _ filter: String, only: Set<String>? = nil) -> [WorkbenchAPISpec.Call] {
        let words = filter.lowercased().split(separator: " ").map(String.init)
        guard !words.isEmpty || only != nil else { return calls }
        return calls.filter { call in
            if let only, !only.contains(call.id) { return false }
            let text = "\(call.id) \(call.name) \(call.summary) \(call.group)".lowercased()
            return words.allSatisfy(text.contains)
        }
    }

    /// Pick all of `ids`, or drop them all when every one is picked. Pure, so it is tested.
    nonisolated static func toggled(_ picked: Set<String>, _ ids: [String]) -> Set<String> {
        ids.allSatisfy(picked.contains) ? picked.subtracting(ids) : picked.union(ids)
    }

    override func hostChanged(_ client: WorkbenchClient?) {
        guard client != nil else { task?.cancel(); return }
        // A restarted host keeps the picks on screen.
        guard spec == nil else { return refreshLabel() }
        if url != nil { load() } else { stateLabel = "no spec yet" }
    }

    override func perform(_ action: String) -> Bool {
        switch action {
        case "lucaNewClient.down": select(cursor + 1)
        case "lucaNewClient.up": select(cursor - 1)
        case "lucaNewClient.toggle": toggleFocused()
        case "lucaNewClient.all": toggleShown()
        case "lucaNewClient.group": if let call = focused { toggleGroup(call.group) }
        case "lucaNewClient.filter": askFilter()
        case "lucaNewClient.picked": setOnlyPicked(!onlyPicked)
        case "lucaNewClient.rename": if let call = focused { askRename(call) }
        case "lucaNewClient.name": askName()
        case "lucaNewClient.baseURL": askBaseURL()
        case "lucaNewClient.code": toggleCode()
        case "lucaNewClient.write": write()
        case "lucaNewClient.url": askURL()
        case "lucaNewClient.clients": Shell.shared.openOrFocus(TileURI.luca(project: projectId, tool: "clients"))
        case "lucaNewClient.reload": load(again: true)
        case "lucaNewClient.restart": restartHost()
        default: return false
        }
        return true
    }

    override func runCommand(_ verb: String, _ rest: String) -> Bool {
        switch verb {
        case "spec": rest.isEmpty ? askURL() : point(at: rest)
        case "name": rest.isEmpty ? askName() : setName(rest)
        case "base": rest.isEmpty ? askBaseURL() : setBaseURL(rest)
        case "filter": setFilter(rest)
        case "pick":
            let ids = Self.matching(spec?.calls ?? [], rest).map(\.id)
            guard !rest.isEmpty, !ids.isEmpty else { Shell.shared.flash("No call matches \"\(rest)\""); return true }
            change { picked.formUnion(ids) }
        case "write": write()
        default: return false
        }
        return true
    }

    // MARK: The spec

    func askURL() {
        PaletteController.shared.ask("address of an OpenAPI spec (URL, or a file of this project)", initial: url ?? "") { [weak self] text in
            self?.point(at: text)
        }
    }

    func point(at text: String) {
        let text = text.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        uri = uri.with(option: "url", text)
        load()
    }

    func load(again: Bool = false) {
        guard let url else { return askURL() }
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        task?.cancel()
        loading = true
        error = nil
        stateLabel = "reading the spec"
        task = Task { [weak self] in
            do {
                let next = try await host.inspectSpec(url, again: again)
                guard let self, !Task.isCancelled else { return }
                self.take(next)
            } catch {
                guard let self, !Task.isCancelled else { return }
                self.loading = false
                self.error = ErrorText.message(error)
                self.stateLabel = "error"
            }
        }
    }

    private func take(_ next: WorkbenchAPISpec) {
        // The same spec read again keeps what was picked; another one starts over.
        let same = spec?.url == next.url
        let ids = Set(next.calls.map(\.id))
        picked = same ? picked.intersection(ids) : []
        names = same ? names.filter { ids.contains($0.key) } : [:]
        if !same {
            name = next.suggestedName
            baseURL = next.baseURL
            filter = ""
            onlyPicked = false
        }
        spec = next
        preview = nil
        loading = false
        title = "new client · \(next.title)"
        uri = uri.with(option: "url", next.url)
        refresh()
    }

    // MARK: Picking

    /// Any change to what would be written drops the code view's old text.
    private func change(_ edit: () -> Void) {
        edit()
        preview = nil
        refresh()
    }

    private func refresh() {
        let kept = focused?.id
        shown = Self.matching(spec?.calls ?? [], filter, only: onlyPicked ? picked : nil)
        cursor = kept.flatMap { id in shown.firstIndex { $0.id == id } } ?? min(cursor, max(0, shown.count - 1))
        refreshLabel()
    }

    private func refreshLabel() {
        guard let spec else { return }
        stateLabel = "\(picked.count) of \(spec.calls.count) picked"
    }

    func select(_ index: Int) {
        guard preview == nil, !shown.isEmpty else { return }
        cursor = min(max(0, index), shown.count - 1)
    }

    func toggle(_ call: WorkbenchAPISpec.Call) {
        if let index = shown.firstIndex(where: { $0.id == call.id }) { cursor = index }
        change { picked = Self.toggled(picked, [call.id]) }
    }

    private func toggleFocused() {
        guard preview == nil, let call = focused else { return Shell.shared.flash("No call in focus") }
        toggle(call)
    }

    /// `a`: every call the filter shows.
    func toggleShown() {
        guard preview == nil, !shown.isEmpty else { return }
        change { picked = Self.toggled(picked, shown.map(\.id)) }
    }

    /// A group's calls, as far as the filter shows them.
    func toggleGroup(_ group: String) {
        guard preview == nil else { return }
        change { picked = Self.toggled(picked, shown.filter { $0.group == group }.map(\.id)) }
    }

    func askFilter() {
        PaletteController.shared.ask("show calls with… (empty shows all)", initial: filter) { [weak self] text in self?.setFilter(text) }
    }

    func setFilter(_ text: String) {
        filter = text.trimmingCharacters(in: .whitespaces)
        preview = nil
        refresh()
    }

    func setOnlyPicked(_ on: Bool) {
        if on, picked.isEmpty { return Shell.shared.flash("Nothing picked yet") }
        onlyPicked = on
        preview = nil
        refresh()
    }

    func askRename(_ call: WorkbenchAPISpec.Call) {
        PaletteController.shared.ask("method name for \(call.id)", initial: methodName(call)) { [weak self] text in
            let text = text.trimmingCharacters(in: .whitespaces)
            // A renamed call is a wanted one. The host checks the name.
            self?.change {
                self?.names[call.id] = text.isEmpty || text == call.name ? nil : text
                self?.picked.insert(call.id)
            }
        }
    }

    func askName() {
        PaletteController.shared.ask("client name: container.client('…')", initial: name) { [weak self] text in self?.setName(text) }
    }

    func setName(_ text: String) {
        let text = text.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        change { name = text }
    }

    func askBaseURL() {
        PaletteController.shared.ask("the API's base URL", initial: baseURL) { [weak self] text in self?.setBaseURL(text) }
    }

    func setBaseURL(_ text: String) {
        change { baseURL = text.trimmingCharacters(in: .whitespaces) }
    }

    // MARK: Code and write

    private func request(overwrite: Bool = false) -> WorkbenchNewClientRequest? {
        guard let spec else { Shell.shared.flash("Point at a spec first"); return nil }
        // Spec order, so the file reads as the spec does.
        let calls = spec.calls.map(\.id).filter(picked.contains)
        guard !calls.isEmpty else { Shell.shared.flash("Pick at least one call"); return nil }
        return WorkbenchNewClientRequest(url: spec.url, name: name, baseURL: baseURL, calls: calls,
                                         names: names.filter { picked.contains($0.key) }, overwrite: overwrite)
    }

    func toggleCode() {
        if preview != nil { preview = nil; return }
        guard let request = request() else { return }
        plan(request) { [weak self] in self?.preview = $0 }
    }

    private func plan(_ request: WorkbenchNewClientRequest, then done: @escaping (WorkbenchNewClient) -> Void) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        guard !working else { return }
        working = true
        Task { [weak self] in
            do {
                let plan = try await host.previewNewClient(request)
                self?.working = false
                done(plan)
            } catch {
                self?.working = false
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    /// `w`: plan it, ask, write. A file that exists gets its own question.
    func write() {
        guard let request = request() else { return }
        plan(request) { [weak self] plan in
            guard let self else { return }
            let file = plan.change.files.first?.display ?? "the file"
            if let blocked = plan.change.blocked { return Shell.shared.flash(blocked) }
            if plan.change.needsOverwrite {
                return PaletteController.shared.confirm(plan.change.clashes.first ?? "\(file) exists", yes: "Write over it") { [weak self] in
                    guard let self, let request = self.request(overwrite: true) else { return }
                    self.plan(request) { [weak self] in self?.apply(request, $0) }
                }
            }
            let count = plan.methods.count
            PaletteController.shared.confirm("Write \(file) with \(count) method\(count == 1 ? "" : "s")?", yes: "Yes, write it") { [weak self] in
                self?.apply(request, plan)
            }
        }
    }

    private func apply(_ request: WorkbenchNewClientRequest, _ plan: WorkbenchNewClient) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        var request = request
        request.digest = plan.change.digest
        working = true
        stateLabel = "writing"
        Task { [weak self] in
            do {
                let done = try await host.writeNewClient(request)
                guard let self else { return }
                self.working = false
                Shell.shared.flash(([done.text] + plan.change.notes.prefix(1)).joined(separator: " · "))
                if done.restart { self.restartHost() }
                let next = done.key.map { ClientContent.address(project: self.projectId, key: $0) }
                    ?? TileURI.luca(project: self.projectId, tool: "clients")
                _ = Shell.shared.replace(self.tileId, with: next)
            } catch {
                guard let self else { return }
                self.working = false
                self.refreshLabel()
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    override func stop() {
        task?.cancel()
        super.stop()
    }
}

struct NewClientView: View {
    @ObservedObject var model: NewClientContent

    private var p: KitPalette { Theme.palette }
    private var tint: Color { WorkbenchStyle.thingColor("clients") }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: KitTokens.Space.s5) {
                WorkbenchHostLine(status: model.hostStatus)
                header
                if let error = model.error {
                    WorkbenchCard(tint: p.bad.color) {
                        Text(error).font(WorkbenchStyle.body).foregroundStyle(p.bad.color).textSelection(.enabled)
                    }
                }
                if model.spec != nil { settings; bar }
            }
            .padding(.horizontal, WorkbenchStyle.Gap.page)
            .padding(.top, WorkbenchStyle.Gap.page - KitTokens.Space.s2)
            .padding(.bottom, KitTokens.Space.s5)
            .frame(maxWidth: WorkbenchStyle.Size.readable + 100, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            if model.spec != nil {
                Divider().overlay(p.border.color)
                if let preview = model.preview { code(preview) } else { calls }
            } else {
                Spacer(minLength: 0)
            }
        }
        .background(p.surface.color)
    }

    private var header: some View {
        HStack(alignment: .center, spacing: KitTokens.Space.s5) {
            ThingGlyph(symbol: "network", color: tint, size: 44)
            VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
                    Text(model.spec?.title ?? "New client").font(WorkbenchStyle.title).foregroundStyle(p.text.color).lineLimit(1)
                    if let version = model.spec?.version, !version.isEmpty { WorkbenchTag(text: version, color: p.textMuted.color) }
                    if model.loading { ProgressView().controlSize(.small) }
                }
                if let url = model.url {
                    Text(url).font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(p.info.color)
                        .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                } else {
                    Text("Point at an OpenAPI spec, pick the calls you want, and get a client with a method for each.")
                        .font(WorkbenchStyle.body).foregroundStyle(p.textMuted.color).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
            ClientButton(title: model.url == nil ? "Point at a spec" : "Another spec", symbol: "link", color: tint, filled: model.url == nil) { model.askURL() }
                .fixedSize()
                .keyBadge("lucaNewClient.url")
        }
    }

    /// What the client will be called and where it talks to. Each opens its prompt.
    private var settings: some View {
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: KitTokens.Space.s5, verticalSpacing: KitTokens.Space.s3) {
            setting("Name", model.name, "lucaNewClient.name", missing: "give it a name") { model.askName() }
            setting("Base URL", model.baseURL, "lucaNewClient.baseURL", missing: "the spec names no server: set one") { model.askBaseURL() }
        }
    }

    private func setting(_ label: String, _ value: String, _ action: String, missing: String, edit: @escaping () -> Void) -> some View {
        GridRow {
            Text(label).font(WorkbenchStyle.meta).foregroundStyle(p.textMuted.color).gridColumnAlignment(.trailing)
            HStack(spacing: KitTokens.Space.s4) {
                Button(action: edit) {
                    Text(value.isEmpty ? missing : value)
                        .font(WorkbenchStyle.code(KitTokens.TypeScale.sm, weight: .semibold))
                        .foregroundStyle(value.isEmpty ? p.warn.color : p.text.color)
                        .lineLimit(1).truncationMode(.middle)
                        .padding(.horizontal, KitTokens.Space.s4)
                        .padding(.vertical, KitTokens.Space.s2)
                        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.inset.color))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                BoundKey(action: action)
            }
        }
    }

    private var bar: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: KitTokens.Space.s4) { filterButtons; Spacer(minLength: KitTokens.Space.s4); writeButtons }
            VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
                HStack(spacing: KitTokens.Space.s4) { filterButtons }
                HStack(spacing: KitTokens.Space.s4) { writeButtons }
            }
        }
    }

    @ViewBuilder private var filterButtons: some View {
        ClientButton(title: model.filter.isEmpty ? "Filter" : "“\(model.filter)”", symbol: "magnifyingglass",
                     color: model.filter.isEmpty ? p.textMuted.color : p.info.color) { model.askFilter() }
            .fixedSize().keyBadge("lucaNewClient.filter")
        ClientButton(title: "All \(model.shown.count) shown", symbol: "checklist", color: p.textMuted.color) { model.toggleShown() }
            .fixedSize().keyBadge("lucaNewClient.all")
        ClientButton(title: "\(model.picked.count) picked", symbol: "line.3.horizontal.decrease", color: model.onlyPicked ? p.info.color : p.textMuted.color) { model.setOnlyPicked(!model.onlyPicked) }
            .fixedSize().keyBadge("lucaNewClient.picked")
    }

    @ViewBuilder private var writeButtons: some View {
        if model.working { ProgressView().controlSize(.small) }
        ClientButton(title: model.preview == nil ? "Code" : "Calls", symbol: model.preview == nil ? "curlybraces" : "list.bullet", color: tint) { model.toggleCode() }
            .fixedSize().keyBadge("lucaNewClient.code")
        ClientButton(title: "Write the client", symbol: "square.and.arrow.down", color: p.good.color, filled: !model.picked.isEmpty) { model.write() }
            .fixedSize().keyBadge("lucaNewClient.write")
    }

    // MARK: Calls

    private var calls: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    if model.shown.isEmpty {
                        Text("No call matches.").font(WorkbenchStyle.body).foregroundStyle(p.textFaint.color).padding(.vertical, KitTokens.Space.s5)
                    }
                    ForEach(Array(model.shown.enumerated()), id: \.element.id) { index, call in
                        VStack(alignment: .leading, spacing: 2) {
                            // Calls come in group order, so a new group starts a header.
                            if index == 0 || model.shown[index - 1].group != call.group { groupHeader(call.group) }
                            NewClientCallRow(call: call, name: model.methodName(call), renamed: model.names[call.id] != nil,
                                             picked: model.picked.contains(call.id), focused: model.cursor == index, tint: tint,
                                             onRename: { model.askRename(call) })
                                .onTapGesture { model.toggle(call) }
                        }
                        .id(index)
                    }
                }
                .padding(.horizontal, WorkbenchStyle.Gap.page)
                .padding(.vertical, KitTokens.Space.s5)
                .frame(maxWidth: WorkbenchStyle.Size.readable + 100, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onChange(of: model.cursor) { _, index in proxy.scrollTo(index) }
        }
    }

    private func groupHeader(_ group: String) -> some View {
        Button { model.toggleGroup(group) } label: {
            HStack(spacing: KitTokens.Space.s4) {
                RoundedRectangle(cornerRadius: 2).fill(tint).frame(width: 4, height: 16)
                Text(group).font(WorkbenchStyle.ui(KitTokens.TypeScale.sm, weight: .semibold)).foregroundStyle(p.text.color)
                if model.focused?.group == group { BoundKey(action: "lucaNewClient.group") }
                Spacer(minLength: 0)
            }
            .padding(.top, KitTokens.Space.s6)
            .padding(.bottom, KitTokens.Space.s2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Pick or drop the whole group")
    }

    // MARK: Code

    private func code(_ preview: WorkbenchNewClient) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: KitTokens.Space.s6) {
                if let blocked = preview.change.blocked { line(blocked, "nosign", p.bad.color) }
                ForEach(preview.change.clashes, id: \.self) { line($0, "exclamationmark.triangle.fill", WorkbenchStyle.clashColor) }
                ForEach(preview.change.notes, id: \.self) { line($0, "info.circle", p.info.color) }
                if let file = preview.change.files.first {
                    Text(file.display).font(WorkbenchStyle.code(KitTokens.TypeScale.sm, weight: .semibold)).foregroundStyle(p.text.color).textSelection(.enabled)
                }
                Markdown("````ts\n\(preview.code)\n````").tilesMarkdown().textSelection(.enabled)
            }
            .padding(.horizontal, WorkbenchStyle.Gap.page)
            .padding(.vertical, KitTokens.Space.s6)
            .frame(maxWidth: WorkbenchStyle.Size.readable + 100, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func line(_ text: String, _ symbol: String, _ color: Color) -> some View {
        WorkbenchCard(tint: color) {
            HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
                Image(systemName: symbol).foregroundStyle(color)
                Text(text).font(WorkbenchStyle.body).foregroundStyle(p.text.color).textSelection(.enabled)
                Spacer(minLength: 0)
            }
        }
    }
}

private struct NewClientCallRow: View {
    let call: WorkbenchAPISpec.Call
    let name: String
    let renamed: Bool
    let picked: Bool
    let focused: Bool
    let tint: Color
    let onRename: () -> Void

    private var p: KitPalette { Theme.palette }

    var body: some View {
        HStack(alignment: .center, spacing: KitTokens.Space.s5) {
            Image(systemName: picked ? "checkmark.square.fill" : "square")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(picked ? p.good.color : p.textFaint.color)
            MethodPill(method: call.method).fixedSize().frame(width: 92, alignment: .leading)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: KitTokens.Space.s4) {
                    PathText(path: call.path).lineLimit(1).truncationMode(.middle)
                    if call.deprecated { WorkbenchTag(text: "deprecated", color: p.warn.color) }
                }
                if !call.summary.isEmpty {
                    Text(call.summary).font(WorkbenchStyle.meta).foregroundStyle(p.textMuted.color).lineLimit(1)
                }
            }
            Spacer(minLength: KitTokens.Space.s4)
            Text(name)
                .font(WorkbenchStyle.code(KitTokens.TypeScale.xs, weight: picked ? .semibold : .regular))
                .foregroundStyle(renamed ? p.info.color : picked ? p.syntax.function.color : p.textFaint.color)
                .lineLimit(1).truncationMode(.middle)
                .onTapGesture(count: 2, perform: onRename)
            if focused { BoundKey(action: "lucaNewClient.toggle") }
        }
        .padding(.horizontal, KitTokens.Space.s4)
        .padding(.vertical, KitTokens.Space.s3)
        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(picked ? tint.opacity(0.10) : .clear))
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.md).stroke(focused ? tint : .clear, lineWidth: 1.5))
        .contentShape(Rectangle())
    }
}
