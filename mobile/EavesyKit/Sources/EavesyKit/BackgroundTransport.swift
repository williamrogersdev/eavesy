import Foundation

/// What a file upload was for, read back from its request: enough to record
/// its result in the outbox when it finishes with no one waiting for it.
public enum Transfer: Equatable, Hashable, Sendable {
    /// `POST /api/devices/captures` for the capture with this client id.
    case capture(UUID)
    /// `PUT /api/sessions/{meetingId}/segments/{index}`.
    case segment(meetingId: String, index: Int)

    public init?(_ request: URLRequest) {
        guard let url = request.url, let method = request.httpMethod?.uppercased() else { return nil }
        let parts = url.path.split(separator: "/").map(String.init)
        if method == "POST", parts == ["api", "devices", "captures"],
           let id = request.value(forHTTPHeaderField: "x-client-capture-id").flatMap(UUID.init(uuidString:)) {
            self = .capture(id)
        } else if method == "PUT", parts.count == 5, parts[0] == "api", parts[1] == "sessions", parts[3] == "segments", let index = Int(parts[4]) {
            self = .segment(meetingId: parts[2], index: index)
        } else {
            return nil
        }
    }

    /// Two requests with one key upload the same thing: the second waits for
    /// the first instead of sending the bytes again.
    static func key(_ request: URLRequest) -> String {
        if let transfer = Transfer(request) { return "\(transfer)" }
        return "\(request.httpMethod ?? "GET") \(request.url?.absoluteString ?? "")"
    }
}

/// A file upload that ended while nothing in this process was waiting for it:
/// the app was suspended or killed, or the share extension had already gone.
public struct FinishedTransfer: Sendable, Equatable {
    public var transfer: Transfer
    public var status: Int
    public var body: Data

    public init(transfer: Transfer, status: Int, body: Data) {
        self.transfer = transfer
        self.status = status
        self.body = body
    }
}

public extension SyncEngine {
    /// Records a finished background upload in the outbox, as the engine
    /// would have had it been waiting: a capture's id from the server, a
    /// segment marked sent. Anything else (a refusal, an answer it can't read)
    /// is left for the engine, which sends it again; the server keeps one copy.
    /// Returns whether the outbox changed.
    @discardableResult
    nonisolated static func record(_ finished: FinishedTransfer, in store: OutboxStore) -> Bool {
        guard (200..<300).contains(finished.status) else { return false }
        switch finished.transfer {
        case .capture(let id):
            guard let remoteId = EavesyAPI.createdId(finished.body) else { return false }
            let saved = try? store.update(id) { if $0.remoteId == nil { $0.remoteId = remoteId } }
            return saved != nil
        case .segment(let meetingId, let index):
            guard let item = store.items.first(where: { $0.remoteId == meetingId }) else { return false }
            let saved = try? store.update(item.id) { stored in
                if let at = stored.segments.firstIndex(where: { $0.index == index }) { stored.segments[at].uploaded = true }
            }
            return saved != nil
        }
    }
}

/// Which uploads are under way in a background session and who is waiting
/// for each. Kept apart from `URLSession` so it can be tested.
final class TransferBook<Outcome>: @unchecked Sendable {
    typealias Waiter = (Outcome) -> Void

    private let lock = NSLock()
    private var running: [String: Int] = [:]
    private var keys: [Int: String] = [:]
    private var waiters: [Int: [Waiter]] = [:]
    private var bodies: [Int: Data] = [:]

    /// The task already sending this, if one is: a new waiter joins it.
    func join(_ key: String, _ waiter: @escaping Waiter) -> Bool {
        lock.withLock {
            guard let task = running[key] else { return false }
            waiters[task, default: []].append(waiter)
            return true
        }
    }

    /// A task this process started (`waiter` set) or found running from an
    /// earlier one (no waiter: its result is an orphan unless someone joins).
    func begin(_ task: Int, key: String, _ waiter: Waiter? = nil) {
        lock.withLock {
            running[key] = task
            keys[task] = key
            if let waiter { waiters[task, default: []].append(waiter) }
        }
    }

    func received(_ task: Int, _ data: Data) {
        lock.withLock { bodies[task, default: Data()].append(data) }
    }

    /// Ends a task. Returns who was waiting (empty for an orphan) and the answer's body.
    func finish(_ task: Int) -> (waiters: [Waiter], body: Data) {
        lock.withLock {
            if let key = keys.removeValue(forKey: task), running[key] == task { running.removeValue(forKey: key) }
            return (waiters.removeValue(forKey: task) ?? [], bodies.removeValue(forKey: task) ?? Data())
        }
    }

    var count: Int { lock.withLock { running.count } }
}

/// Uploads files through a background `URLSession`: iOS carries the bytes
/// outside the app, so they still go up after the app is suspended or closed,
/// and relaunches the app to hear how they went.
///
/// While the app is running, `send` works like any transport: it waits for
/// the answer. When the answer comes to a later process (or after the share
/// extension has gone), it goes to `orphan`, which records it in the outbox
/// (`SyncEngine.record`). A request for something already under way waits
/// for that transfer rather than sending the bytes a second time.
///
/// Requests without a file body (JSON calls, small pictures) go through the
/// ordinary session: background sessions only take files.
public final class BackgroundTransport: NSObject, HTTPTransport, URLSessionDataDelegate, @unchecked Sendable {
    public typealias Answer = Result<(Data, HTTPURLResponse), Error>

    public let identifier: String
    private let foreground: HTTPTransport
    private let orphan: @Sendable (FinishedTransfer) -> Void
    private let book = TransferBook<Answer>()
    private let lock = NSLock()
    private var session: URLSession!
    private var ready = false
    private var readyWaiters: [CheckedContinuation<Void, Never>] = []
    private var eventsDone: [@Sendable () -> Void] = []

    /// `sharedContainer`: the App Group, so a session the share extension
    /// started can hand its files and results to the app.
    public init(
        identifier: String,
        sharedContainer: String? = AppGroup.identifier,
        foreground: HTTPTransport = URLSessionTransport(),
        orphan: @escaping @Sendable (FinishedTransfer) -> Void
    ) {
        self.identifier = identifier
        self.foreground = foreground
        self.orphan = orphan
        super.init()
        let configuration = URLSessionConfiguration.background(withIdentifier: identifier)
        configuration.sharedContainerIdentifier = sharedContainer
        configuration.sessionSendsLaunchEvents = true
        configuration.isDiscretionary = false
        // Waits out a dead network rather than failing, but not forever: after
        // a day the engine gets an error, backs off and sends it again.
        configuration.timeoutIntervalForResource = 24 * 60 * 60
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        // Uploads started by an earlier process are still running: adopt them
        // before sending anything, so a retry joins them instead of doubling them.
        session.getAllTasks { [weak self] tasks in
            guard let self else { return }
            for task in tasks where task.state == .running || task.state == .suspended {
                if let request = task.originalRequest { self.book.begin(task.taskIdentifier, key: Transfer.key(request)) }
            }
            let waiting: [CheckedContinuation<Void, Never>] = self.lock.withLock {
                self.ready = true
                defer { self.readyWaiters = [] }
                return self.readyWaiters
            }
            waiting.forEach { $0.resume() }
        }
    }

    /// Uploads under way in this session.
    public var running: Int { book.count }

    public func send(_ request: URLRequest, body: HTTPBody) async throws -> (Data, HTTPURLResponse) {
        guard case .file(let file) = body else { return try await foreground.send(request, body: body) }
        await waitUntilReady()
        let key = Transfer.key(request)
        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>) in
            let waiter: (Answer) -> Void = { continuation.resume(with: $0) }
            if book.join(key, waiter) { return }
            let task = session.uploadTask(with: request, fromFile: file)
            book.begin(task.taskIdentifier, key: key, waiter)
            task.resume()
        }
    }

    /// Starts an upload nobody will wait for; its result goes to `orphan`
    /// if this process is still here, or to the app if not.
    public func enqueue(_ request: URLRequest, file: URL) async {
        await waitUntilReady()
        let key = Transfer.key(request)
        if book.join(key, { _ in }) { return }
        let task = session.uploadTask(with: request, fromFile: file)
        book.begin(task.taskIdentifier, key: key)
        task.resume()
    }

    /// The system's completion handler from `handleEventsForBackgroundURLSession`:
    /// called once every event waiting for this session has been delivered.
    public func whenEventsDelivered(_ done: @escaping @Sendable () -> Void) {
        lock.withLock { eventsDone.append(done) }
    }

    /// Lets the session go once its uploads finish (an extension's session, in the app).
    public func finishAndRelease() {
        session.finishTasksAndInvalidate()
    }

    private func waitUntilReady() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let now: Bool = lock.withLock {
                if ready { return true }
                readyWaiters.append(continuation)
                return false
            }
            if now { continuation.resume() }
        }
    }

    // MARK: URLSessionDataDelegate

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        book.received(dataTask.taskIdentifier, data)
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let (waiters, body) = book.finish(task.taskIdentifier)
        let response = task.response as? HTTPURLResponse
        let answer: Answer
        if let error {
            answer = .failure(error)
        } else if let response {
            answer = .success((body, response))
        } else {
            answer = .failure(URLError(.badServerResponse))
        }
        if !waiters.isEmpty {
            waiters.forEach { $0(answer) }
        } else if error == nil, let response, let request = task.originalRequest, let transfer = Transfer(request) {
            orphan(FinishedTransfer(transfer: transfer, status: response.statusCode, body: body))
        }
    }

    public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let done = lock.withLock {
            defer { eventsDone = [] }
            return eventsDone
        }
        done.forEach { $0() }
    }
}
