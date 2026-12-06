import Foundation
import Network

/// A request the stub received.
struct StubRequest {
    let method: String
    /// Path without the query.
    let path: String
    let query: [String: String]
    /// Header names in lower case.
    let headers: [String: String]
    let body: Data
}

struct StubResponse {
    var status = 200
    var contentType = "application/json"
    var body = Data()

    static func json(_ value: Any, status: Int = 200) -> StubResponse {
        StubResponse(status: status, body: (try? JSONSerialization.data(withJSONObject: value)) ?? Data())
    }

    static let notFound = json(["error": "not found"], status: 404)
}

/// A small HTTP/1.1 server on this machine's loopback. The simulator shares
/// the Mac's network, so the app under test reaches it at `localhost`.
/// One request per connection: enough for a URLSession client.
final class StubServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "stub-server")
    private let handler: @Sendable (StubRequest) -> StubResponse

    init(port: UInt16, handler: @escaping @Sendable (StubRequest) -> StubResponse) throws {
        // No address reuse: if something else holds the port, this throws and
        // the test fails, instead of that something answering the app.
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: port)!)
        listener = try NWListener(using: parameters)
        self.handler = handler
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return connection.cancel() }
            connection.start(queue: self.queue)
            self.read(connection, buffered: Data())
        }
        listener.start(queue: queue)
    }

    func stop() { listener.cancel() }

    private func read(_ connection: NWConnection, buffered: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, error in
            guard let self else { return connection.cancel() }
            var buffered = buffered
            if let data { buffered.append(data) }
            if let request = Self.parse(buffered) {
                return self.send(self.handler(request), on: connection)
            }
            if done || error != nil { return connection.cancel() }
            self.read(connection, buffered: buffered)
        }
    }

    /// Nil until the head and the whole body (by `content-length`) have arrived.
    private static func parse(_ data: Data) -> StubRequest? {
        guard let headEnd = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let lines = String(decoding: data[..<headEnd.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let start = lines[0].split(separator: " ")
        guard start.count >= 2 else { return nil }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let length = Int(headers["content-length"] ?? "") ?? 0
        let body = data[headEnd.upperBound...]
        guard body.count >= length else { return nil }
        let target = URLComponents(string: String(start[1]))
        var query: [String: String] = [:]
        for item in target?.queryItems ?? [] { query[item.name] = item.value ?? "" }
        return StubRequest(method: String(start[0]), path: target?.path ?? String(start[1]), query: query, headers: headers, body: Data(body.prefix(length)))
    }

    private func send(_ response: StubResponse, on connection: NWConnection) {
        let reason = HTTPURLResponse.localizedString(forStatusCode: response.status).capitalized
        let head = "HTTP/1.1 \(response.status) \(reason)\r\ncontent-type: \(response.contentType)\r\ncontent-length: \(response.body.count)\r\nconnection: close\r\n\r\n"
        connection.send(content: Data(head.utf8) + response.body, completion: .contentProcessed { _ in connection.cancel() })
    }
}
