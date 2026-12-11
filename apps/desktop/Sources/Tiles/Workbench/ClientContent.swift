import SwiftUI
import Combine

/// `luca://<project>/client/<key>`: one client instance's workbench. Its
/// call log (newest first, live from `clientLog` frames), its methods with
/// their docs, and the last method call. The host keeps the log, redacts
/// it and reads what the user types; this tile only draws.
///
/// `j`/`k` move over the log, `Enter` opens or closes a call. `s` sends a
/// request (`POST /bikes {"color":"red"}`; a rest client only), `a` sends
/// the call in focus again (the prompt starts with it), `m` calls a method,
/// `e` opens a console beside the tile where `api` is this client, `o` the
/// inspector, `x` clears the log, `h` headers, `v` body as tree or text,
/// `u` up to the clients tile. `:send <line>`, `:call <method> [args]`.
/// A request that would change data off this Mac asks first.
@MainActor
final class ClientContent: WorkbenchContent {
    static let kind = TileKind(id: "luca-client", label: "Client", glyph: "network") { uri, _ in
        ClientContent(uri: uri)
    }

    nonisolated static func address(project: String, key: String) -> TileURI {
        TileURI.luca(project: project, tool: "client", id: key)
    }

    /// The last method call, as the host answered it.
    struct CallShown: Equatable {
        let call: String
        let ok: Bool
        let result: WorkbenchClientPayload?
        let error: String?
        let ms: Int?
    }

    let key: String
    @Published private(set) var detail: WorkbenchClientDetail?
    @Published private(set) var error: String?
    @Published private(set) var cursor = 0
    /// The call open in the log, by entry id.
    @Published var openEntry: String?
    @Published var showHeaders = false
    @Published var bodyAsText = false
    @Published private(set) var lastCall: CallShown?
    @Published private(set) var calling: String?
    /// What the send prompt starts with next time.
    private var lastLine = "GET /"
    private var task: Task<Void, Never>?
    private var frames: AnyCancellable?

    init(uri: TileURI) {
        key = uri.id ?? ""
        super.init(kindId: Self.kind.id, uri: uri, title: "\(ProjectHub.shared.displayName(uri.authority)) client")
    }

    override func makeBody() -> AnyView { AnyView(ClientWorkbenchView(model: self)) }

    var log: [WorkbenchClientLogEntry] { detail?.log ?? [] }
    var focusedEntry: WorkbenchClientLogEntry? { log.indices.contains(cursor) ? log[cursor] : nil }

    override func hostChanged(_ client: WorkbenchClient?) {
        frames = client?.events
            .filter { [key] in ($0.type == "clientLog" && $0.key == key) || $0.type == "clients" }
            .sink { [weak self] frame in self?.take(frame) }
        if client != nil { reload() } else { task?.cancel(); detail = nil }
    }

    /// A log frame: a new call goes on top, a finished one replaces itself.
    private func take(_ frame: WorkbenchEvent) {
        guard frame.type == "clientLog", let entry = frame.entry, var detail else {
            // Counts changed, or the instance went: read the instance again.
            if frame.type == "clients" { reload(quiet: true) }
            return
        }
        let kept = focusedEntry?.id
        detail.log = Self.merge(detail.log, entry)
        self.detail = detail
        if let kept, let index = detail.log.firstIndex(where: { $0.id == kept }) { cursor = index }
    }

    /// Put an entry in the log: in place when its id is there, else on top. Pure, so it is tested.
    nonisolated static func merge(_ log: [WorkbenchClientLogEntry], _ entry: WorkbenchClientLogEntry, limit: Int = 200) -> [WorkbenchClientLogEntry] {
        var out = log
        if let index = out.firstIndex(where: { $0.id == entry.id }) {
            out[index] = entry
        } else {
            out.insert(entry, at: 0)
            if out.count > limit { out.removeLast(out.count - limit) }
        }
        return out
    }

    override func perform(_ action: String) -> Bool {
        switch action {
        case "lucaClient.next": select(cursor + 1)
        case "lucaClient.prev": select(cursor - 1)
        case "lucaClient.toggle": toggleFocused()
        case "lucaClient.send": askSend(initial: lastLine)
        case "lucaClient.again": sendAgain()
        case "lucaClient.call": pickMethod()
        case "lucaClient.console": openConsole()
        case "lucaClient.inspect": inspect()
        case "lucaClient.clear": clear()
        case "lucaClient.headers": showHeaders.toggle()
        case "lucaClient.view": bodyAsText.toggle()
        case "lucaClient.clients": Shell.shared.openOrFocus(TileURI.luca(project: projectId, tool: "clients"))
        case "lucaClient.reload": reload()
        case "lucaClient.restart": restartHost()
        default: return false
        }
        return true
    }

    override func runCommand(_ verb: String, _ rest: String) -> Bool {
        switch verb {
        case "send":
            if rest.isEmpty { askSend(initial: lastLine) } else { send(rest, confirmed: false) }
        case "call":
            let parts = rest.split(separator: " ", maxSplits: 1).map(String.init)
            guard let name = parts.first else { pickMethod(); return true }
            call(name, args: parts.count > 1 ? parts[1] : "")
        default: return false
        }
        return true
    }

    func select(_ index: Int) {
        guard !log.isEmpty else { cursor = 0; return }
        cursor = min(max(0, index), log.count - 1)
    }

    func toggleFocused() {
        guard let entry = focusedEntry else { return Shell.shared.flash("No call in focus") }
        openEntry = openEntry == entry.id ? nil : entry.id
    }

    func toggle(_ entry: WorkbenchClientLogEntry) {
        if let index = log.firstIndex(where: { $0.id == entry.id }) { cursor = index }
        openEntry = openEntry == entry.id ? nil : entry.id
    }

    // MARK: Requests

    func askSend(initial: String) {
        guard detail?.instance.rest == true else { return Shell.shared.flash("Only a rest client sends raw requests: m calls a method") }
        PaletteController.shared.ask("send through \(detail?.instance.title ?? "this client") · METHOD /path {json}", initial: initial) { [weak self] text in
            self?.send(text, confirmed: false)
        }
    }

    /// `a`: the call in focus, in the prompt to change or send as is.
    func sendAgain() {
        guard let line = focusedEntry?.line else { return Shell.shared.flash("Put focus on an HTTP call") }
        askSend(initial: line)
    }

    func send(_ line: String, confirmed: Bool) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        lastLine = line
        Task { [weak self] in
            do {
                try await host.sendClient(self?.key ?? "", line: line, confirmed: confirmed)
                // The entry arrives as a frame; show it open.
                guard let self else { return }
                self.cursor = 0
                self.openEntry = self.log.first?.id
            } catch WorkbenchError.http(409, let message) {
                PaletteController.shared.confirm("\(message). Send it?", yes: "Send it") { [weak self] in
                    self?.send(line, confirmed: true)
                }
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    // MARK: Methods

    func pickMethod() {
        guard let detail else { return Shell.shared.flash("Still loading") }
        guard !detail.methods.isEmpty else { return Shell.shared.flash("\(detail.instance.id) lists no methods") }
        PaletteController.shared.choose("call a method on \(detail.instance.title)", detail.methods.map { method in
            PaletteChoice(title: method.signature, detail: method.description) { [weak self] in self?.ask(method) }
        })
    }

    func ask(_ method: WorkbenchHelper.Method) {
        guard method.askArgs else { return call(method.name, args: "") }
        PaletteController.shared.ask("\(method.signature) · \(method.argsHint)") { [weak self] text in
            self?.call(method.name, args: text)
        }
    }

    func call(_ name: String, args: String) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        calling = name
        Task { [weak self] in
            guard let self else { return }
            do {
                let answer = try await host.callClient(self.key, method: name, args: args)
                self.calling = nil
                self.lastCall = CallShown(call: answer.call ?? name, ok: answer.ok, result: answer.result, error: answer.error, ms: answer.ms)
            } catch {
                self.calling = nil
                self.lastCall = CallShown(call: name, ok: false, result: nil, error: ErrorText.message(error), ms: nil)
            }
        }
    }

    // MARK: Around the tile

    /// `e`: a console beside the tile, where `api` is this client.
    func openConsole() {
        guard let session = detail?.consoleSession else { return Shell.shared.flash("Still loading") }
        if let tile = Shell.shared.tiles.values.first(where: {
            $0.content.kindId == ConsoleContent.kind.id && $0.uri.authority == projectId && ($0.uri.id ?? "default") == session
        }) {
            return Shell.shared.focusTile(tile.id)
        }
        _ = Shell.shared.open(ConsoleContent.address(project: projectId, session: session, run: "api"), focus: true, near: tileId, group: true)
    }

    func inspect() {
        guard let detail else { return Shell.shared.flash("Still loading") }
        Shell.shared.openOrFocus(TileURI.luca(project: projectId, tool: "helper", id: "clients/\(detail.instance.id)"))
    }

    func clear() {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        Task { [weak self] in
            do {
                try await host.clearClientLog(self?.key ?? "")
                self?.openEntry = nil
                self?.reload(quiet: true)
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    func reload(quiet: Bool = false) {
        guard let host else { return }
        task?.cancel()
        if !quiet { stateLabel = detail == nil ? "loading" : "updating" }
        task = Task { [weak self] in
            guard let self else { return }
            do {
                let next = try await host.clientDetail(self.key)
                guard !Task.isCancelled else { return }
                self.detail = next
                self.error = nil
                self.title = "\(ProjectHub.shared.displayName(self.projectId)) \(next.instance.title)"
                self.select(self.cursor)
                self.stateLabel = "\(next.instance.calls) calls"
            } catch WorkbenchError.http(404, _) {
                guard !Task.isCancelled else { return }
                self.detail = nil
                self.error = "This client is no longer in the list. The clients tile (u) makes a new one."
                self.stateLabel = "gone"
            } catch {
                guard !Task.isCancelled else { return }
                self.error = ErrorText.message(error)
                self.stateLabel = "error"
            }
        }
    }

    override func stop() {
        task?.cancel()
        frames = nil
        super.stop()
    }
}

struct ClientWorkbenchView: View {
    @ObservedObject var model: ClientContent

    private var p: KitPalette { Theme.palette }
    private var tint: Color { WorkbenchStyle.thingColor("clients") }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.section) {
                    WorkbenchHostLine(status: model.hostStatus)
                    if let error = model.error {
                        WorkbenchCard(tint: p.bad.color) {
                            Text(error).font(WorkbenchStyle.body).foregroundStyle(p.bad.color).textSelection(.enabled)
                        }
                    }
                    if let detail = model.detail {
                        header(detail)
                        if let call = model.lastCall ?? model.calling.map({ ClientContent.CallShown(call: "\($0)(…)", ok: true, result: nil, error: nil, ms: nil) }) {
                            callCard(call)
                        }
                        logSection(detail)
                        methodsSection(detail)
                    } else if model.hostStatus == .running, model.error == nil {
                        ProgressView().controlSize(.small)
                    }
                }
                .padding(.horizontal, WorkbenchStyle.Gap.page)
                .padding(.vertical, WorkbenchStyle.Gap.page - KitTokens.Space.s2)
                .frame(maxWidth: WorkbenchStyle.Size.readable + 100, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onChange(of: model.cursor) { _, index in
                withAnimation(.easeOut(duration: KitTokens.Motion.fast)) { proxy.scrollTo("log-\(index)") }
            }
        }
        .background(p.surface.color)
    }

    private func header(_ detail: WorkbenchClientDetail) -> some View {
        let instance = detail.instance
        return VStack(alignment: .leading, spacing: KitTokens.Space.s4) {
            HStack(alignment: .center, spacing: KitTokens.Space.s5) {
                ThingGlyph(symbol: "network", color: tint, size: 44)
                VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                    HStack(spacing: KitTokens.Space.s4) {
                        Text(instance.title).font(WorkbenchStyle.code(KitTokens.TypeScale.xl, weight: .semibold)).foregroundStyle(p.text.color)
                        if instance.by == "project" { WorkbenchTag(text: "made by the project", color: p.syntax.type.color) }
                    }
                    if let baseURL = instance.baseURL, baseURL != "/" {
                        Text(baseURL).font(WorkbenchStyle.code(KitTokens.TypeScale.sm)).foregroundStyle(p.info.color).textSelection(.enabled)
                    }
                }
                Spacer(minLength: 0)
            }
            if !detail.summary.isEmpty {
                docProse(detail.summary)
                    .font(WorkbenchStyle.body)
                    .foregroundStyle(p.textMuted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // A row when it fits, else a column: squeezed capsules are unreadable.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: KitTokens.Space.s4) { actions(instance) }
                VStack(alignment: .leading, spacing: KitTokens.Space.s3) { actions(instance) }
            }
        }
    }

    @ViewBuilder private func actions(_ instance: WorkbenchClients.Instance) -> some View {
        if instance.rest {
            ClientButton(title: "Send a request", symbol: "paperplane.fill", color: p.good.color, filled: true) { model.askSend(initial: "GET /") }
                .fixedSize()
                .keyBadge("lucaClient.send")
        }
        ClientButton(title: "Call a method", symbol: "function", color: tint) { model.pickMethod() }
            .fixedSize()
            .keyBadge("lucaClient.call")
        ClientButton(title: "Console", symbol: "chevron.left.forwardslash.chevron.right", color: p.textMuted.color) { model.openConsole() }
            .fixedSize()
            .keyBadge("lucaClient.console")
        ClientButton(title: "Docs", symbol: "doc.text", color: p.textMuted.color) { model.inspect() }
            .fixedSize()
            .keyBadge("lucaClient.inspect")
    }

    private func callCard(_ call: ClientContent.CallShown) -> some View {
        WorkbenchSection(title: "Last method call", color: call.ok ? p.good.color : p.bad.color) {
            WorkbenchCard(tint: call.ok ? p.good.color : p.bad.color) {
                VStack(alignment: .leading, spacing: KitTokens.Space.s4) {
                    HStack(spacing: KitTokens.Space.s4) {
                        Text(call.call).font(WorkbenchStyle.code(KitTokens.TypeScale.sm, weight: .semibold)).foregroundStyle(p.text.color)
                        Spacer(minLength: 0)
                        if model.calling != nil { ProgressView().controlSize(.small) }
                        if let ms = call.ms { Text("\(ms) ms").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color) }
                    }
                    if let error = call.error {
                        Text(error).font(WorkbenchStyle.body).foregroundStyle(p.bad.color).textSelection(.enabled)
                    } else if let result = call.result {
                        ClientPayloadView(payload: result, asText: model.bodyAsText, tone: p.good.color)
                    }
                }
            }
        }
    }

    private func logSection(_ detail: WorkbenchClientDetail) -> some View {
        WorkbenchSection(title: "Calls", note: "newest first", count: detail.log.count, color: tint) {
            if detail.log.isEmpty {
                Text(detail.instance.rest
                     ? "No calls yet. Press s to send one, or use it from the console (e) or your code: every call shows here."
                     : "No events yet. Calls show here as the client emits events.")
                    .font(WorkbenchStyle.body)
                    .foregroundStyle(p.textFaint.color)
                    .padding(.vertical, KitTokens.Space.s3)
            }
            ForEach(Array(detail.log.enumerated()), id: \.element.id) { index, entry in
                ClientLogRow(entry: entry, focused: model.cursor == index, open: model.openEntry == entry.id,
                             showHeaders: model.showHeaders, bodyAsText: model.bodyAsText)
                    .id("log-\(index)")
                    .onTapGesture { model.toggle(entry) }
            }
        }
    }

    private func methodsSection(_ detail: WorkbenchClientDetail) -> some View {
        WorkbenchSection(title: "Methods", count: detail.methods.count, color: p.syntax.function.color) {
            WorkbenchCard {
                VStack(alignment: .leading, spacing: KitTokens.Space.s5) {
                    ForEach(detail.methods) { method in
                        VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                            Text(method.signature)
                                .font(WorkbenchStyle.code(KitTokens.TypeScale.sm, weight: .semibold))
                                .foregroundStyle(p.syntax.function.color)
                                .textSelection(.enabled)
                            if !method.description.isEmpty {
                                docProse(method.description)
                                    .font(WorkbenchStyle.meta)
                                    .foregroundStyle(p.textMuted.color)
                                    .lineLimit(3)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .contentShape(Rectangle())
                        .onTapGesture(count: 2) { model.ask(method) }
                    }
                }
            }
        }
    }
}

/// A body, query or result: the console's tree, or its text.
struct ClientPayloadView: View {
    let payload: WorkbenchClientPayload
    let asText: Bool
    let tone: Color

    private var p: KitPalette { Theme.palette }

    var body: some View {
        if payload.kind == "empty" {
            Text("Empty").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
        } else if let tree = payload.tree, tree.children != nil, !asText {
            ConsoleTreeRow(node: tree)
        } else {
            Text(payload.text)
                .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                .foregroundStyle(payload.kind == "json" ? WorkbenchStyle.valueColor(payload.tree?.type ?? "string") : p.textBody.color)
                .lineSpacing(3)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct ClientLogRow: View {
    let entry: WorkbenchClientLogEntry
    let focused: Bool
    let open: Bool
    let showHeaders: Bool
    let bodyAsText: Bool

    private var p: KitPalette { Theme.palette }

    private var tone: Color {
        if entry.pending { return p.info.color }
        if entry.kind == "event" { return entry.ok ? WorkbenchStyle.thingColor("clients") : p.bad.color }
        if entry.statusClass == "error" { return p.bad.color }
        if entry.statusClass == "cache" { return p.syntax.type.color }
        return WorkbenchStyle.color(.status(entry.statusClass))
    }

    var body: some View {
        WorkbenchCard(tint: tone) {
            VStack(alignment: .leading, spacing: KitTokens.Space.s4) {
                summary
                if open { details }
            }
        }
        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.lg).stroke(focused ? tone : .clear, lineWidth: 1.5))
        .contentShape(Rectangle())
    }

    @ViewBuilder private var summary: some View {
        HStack(alignment: .center, spacing: KitTokens.Space.s4) {
            if entry.kind == "http" {
                MethodPill(method: entry.method ?? "GET")
                Text(entry.url ?? "")
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.sm, weight: .semibold))
                    .foregroundStyle(p.text.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
            } else {
                WorkbenchTag(text: "event", color: tone)
                Text(entry.name ?? "")
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.sm, weight: .semibold))
                    .foregroundStyle(p.text.color)
            }
            Spacer(minLength: KitTokens.Space.s4)
            if entry.pending {
                ProgressView().controlSize(.small)
            } else if entry.kind == "http" {
                if entry.cached == true { WorkbenchTag(text: "cache", color: tone) }
                Text(entry.status.map(String.init) ?? "failed")
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.md, weight: .bold))
                    .foregroundStyle(tone)
                if let ms = entry.ms {
                    Text("\(ms) ms").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
                }
            }
            if focused { BoundKey(action: "lucaClient.toggle") }
        }
        if !open, entry.kind == "event", let text = entry.text, !text.isEmpty {
            Text(text).font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(p.textMuted.color).lineLimit(2)
        }
        if !open, let error = entry.error {
            Text(error).font(WorkbenchStyle.meta).foregroundStyle(p.bad.color).lineLimit(2)
        }
    }

    @ViewBuilder private var details: some View {
        if entry.kind == "event" {
            Text(entry.text ?? "")
                .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                .foregroundStyle(p.textBody.color)
                .textSelection(.enabled)
        } else {
            if let full = entry.fullUrl {
                Text(full).font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(p.info.color).textSelection(.enabled)
            }
            if let error = entry.error {
                Text(error).font(WorkbenchStyle.body).foregroundStyle(p.bad.color).textSelection(.enabled)
            }
            HStack(spacing: KitTokens.Space.s4) {
                BoundKey(action: "lucaClient.headers")
                Text(showHeaders ? "headers shown" : "headers hidden").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
                BoundKey(action: "lucaClient.view")
                Text(bodyAsText ? "bodies as text" : "bodies as a tree").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
                BoundKey(action: "lucaClient.again")
                Text("send again").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
            }
            if showHeaders, let headers = entry.requestHeaders, !headers.isEmpty { headerGrid("Request headers", headers) }
            if let params = entry.params, params.kind != "empty" { part("Query") { ClientPayloadView(payload: params, asText: bodyAsText, tone: p.info.color) } }
            if let body = entry.body, body.kind != "empty" { part("Body sent") { ClientPayloadView(payload: body, asText: bodyAsText, tone: p.info.color) } }
            if showHeaders, let headers = entry.responseHeaders, !headers.isEmpty { headerGrid("Response headers", headers) }
            if let response = entry.response, !entry.pending {
                part("Response\(entry.statusText.map { " · \($0)" } ?? "")") { ClientPayloadView(payload: response, asText: bodyAsText, tone: tone) }
            }
        }
    }

    private func part<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
            Text(title).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold)).foregroundStyle(p.textMuted.color)
            content()
                .padding(KitTokens.Space.s4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.inset.color.opacity(0.7)))
        }
    }

    private func headerGrid(_ title: String, _ headers: [WorkbenchResponse.Header]) -> some View {
        part(title) {
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: KitTokens.Space.s6, verticalSpacing: KitTokens.Space.s3) {
                ForEach(Array(headers.enumerated()), id: \.offset) { _, h in
                    GridRow {
                        Text(h.name).foregroundStyle(WorkbenchStyle.keyColor).gridColumnAlignment(.trailing)
                        Text(h.value).foregroundStyle(h.value == "[redacted]" ? p.warn.color : p.textBody.color).textSelection(.enabled)
                    }
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs))
                }
            }
        }
    }
}
