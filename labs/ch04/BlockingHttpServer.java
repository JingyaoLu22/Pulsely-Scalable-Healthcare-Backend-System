import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Ch 4 lab: the CLASSIC blocking, thread-per-connection HTTP/1.1 server.
 * The book's "enterprise lens" contrast to Pulsely v0's event loop.
 *
 *   java labs/ch04/BlockingHttpServer.java <port> pool <N>     fixed pool of N OS threads
 *   java labs/ch04/BlockingHttpServer.java <port> unbounded    one NEW OS thread per connection
 *
 * Every read here is a BLOCKING read: when the socket has no data, the calling
 * OS thread is taken off the run queue until bytes arrive. A connection holds
 * its thread for its whole life, including idle keep-alive time (like a
 * servlet container's classic blocking connector).
 *
 * Routes (same as labs/ch04/loop-server.ts):
 *   GET  /      → small JSON
 *   GET  /cpu   → CPU-bound work (xorshift32, -DcpuIters=N), checksum in the body
 *   POST *      → reads the body, 201
 * Synthetic lab data only. Minimal parsing: this is a contrast specimen, not Pulsely.
 */
public class BlockingHttpServer {
  public static void main(String[] args) throws IOException {
    int port = args.length > 0 ? Integer.parseInt(args[0]) : 3100;
    String mode = args.length > 1 ? args[1] : "pool";
    int poolSize = args.length > 2 ? Integer.parseInt(args[2]) : 32;
    long cpuIters = Long.parseLong(System.getProperty("cpuIters", "20000000"));

    ExecutorService pool = mode.equals("unbounded") ? null : Executors.newFixedThreadPool(poolSize);
    ServerSocket server = new ServerSocket();
    server.setReuseAddress(true);
    server.bind(new InetSocketAddress("0.0.0.0", port), 4096);
    System.out.println("blocking server on :" + port + " mode=" + mode + (pool != null ? " pool=" + poolSize : "")
        + " cpuIters=" + cpuIters + " pid=" + ProcessHandle.current().pid());

    while (true) {
      Socket conn = server.accept(); // BLOCKS the acceptor thread until a client connects
      Runnable job = () -> handle(conn, cpuIters);
      if (pool == null) {
        Thread.ofPlatform().name("conn-" + conn.getPort()).start(job); // one OS thread per connection
      } else {
        pool.submit(job); // queued (unbounded) if all N threads are busy
      }
    }
  }

  /** xorshift32: the same arithmetic as labs/ch04/cpu-work.ts, so both runtimes do identical work. */
  static int cpuWork(long iters) {
    int x = 0x12345678;
    for (long i = 0; i < iters; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
    }
    return x;
  }

  static void handle(Socket conn, long cpuIters) {
    try (conn;
        InputStream in = new BufferedInputStream(conn.getInputStream());
        OutputStream out = new BufferedOutputStream(conn.getOutputStream())) {
      conn.setTcpNoDelay(true);
      while (true) {
        // Read the head byte by byte until CRLFCRLF. Each read may BLOCK this thread.
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        int last4 = 0, b;
        while ((b = in.read()) != -1) {
          head.write(b);
          last4 = (last4 << 8) | b;
          if (last4 == 0x0D0A0D0A) break;
        }
        if (b == -1) return; // peer closed

        String[] lines = head.toString(StandardCharsets.ISO_8859_1).split("\r\n");
        String[] requestLine = lines[0].split(" ");
        String method = requestLine[0];
        String path = requestLine.length > 1 ? requestLine[1] : "/";
        int contentLength = 0;
        boolean close = false;
        for (int i = 1; i < lines.length; i++) {
          int colon = lines[i].indexOf(':');
          if (colon < 0) continue;
          String name = lines[i].substring(0, colon).trim().toLowerCase();
          String value = lines[i].substring(colon + 1).trim();
          if (name.equals("content-length")) contentLength = Integer.parseInt(value);
          if (name.equals("connection") && value.equalsIgnoreCase("close")) close = true;
        }
        byte[] body = in.readNBytes(contentLength); // BLOCKS until the whole body arrives
        if (body.length < contentLength) return;

        int status = 200;
        String json;
        if (path.startsWith("/cpu")) {
          json = "{\"checksum\":" + Integer.toUnsignedString(cpuWork(cpuIters)) + "}";
        } else if (method.equals("POST")) {
          status = 201;
          json = "{\"bytes\":" + body.length + "}";
        } else {
          json = "{\"service\":\"blocking-lab\"}";
        }
        byte[] payload = json.getBytes(StandardCharsets.UTF_8);
        String responseHead = "HTTP/1.1 " + status + (status == 201 ? " Created" : " OK") + "\r\n"
            + "Content-Type: application/json\r\n"
            + "Content-Length: " + payload.length + "\r\n" // byte length, as in Ch 2
            + "Connection: " + (close ? "close" : "keep-alive") + "\r\n\r\n";
        out.write(responseHead.getBytes(StandardCharsets.ISO_8859_1));
        out.write(payload);
        out.flush();
        if (close) return;
      }
    } catch (IOException e) {
      // client went away: normal network weather
    }
  }
}
