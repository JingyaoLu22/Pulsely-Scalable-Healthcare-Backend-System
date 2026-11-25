import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Ch 9 Ex 3: Pulsely's POST /encounters on the JVM, THREAD-PER-REQUEST, with the
 * JDK's built-in HTTP server (no Spring: Java is a comparison lens in this
 * project, so only the JDK is used; the Spring controller it stands for is in
 * labs/ch09/spring/EncounterController.java).
 *
 *   java labs/ch09/EncounterServer.java <port> pool200    fixed pool of 200 platform threads (Tomcat's default maxThreads)
 *   java labs/ch09/EncounterServer.java <port> unbounded  a new platform thread whenever none is idle (cached pool)
 *   java labs/ch09/EncounterServer.java <port> virtual    one VIRTUAL thread per request (Project Loom, JDK 21+)
 *
 * The handler: read the body, a minimal parse gate (the @Valid of the sketch),
 * then a BLOCKING 50 ms wait standing in for the JDBC round-trip
 * (-DdbMs=N). Thread.sleep blocks exactly the way a synchronous socket read
 * does: a platform thread is parked by the kernel and holds its ~1 MB stack;
 * a virtual thread UNMOUNTS from its carrier, which then runs other work.
 * Synthetic data only.
 */
public class EncounterServer {
  private static final Pattern PATIENT = Pattern.compile("\"patientId\"\\s*:\\s*\"(p-\\d{4})\"");
  private static final Pattern DURATION = Pattern.compile("\"durationMinutes\"\\s*:\\s*(\\d{1,3})(?=[,}\\s])");

  public static void main(String[] args) throws IOException {
    int port = Integer.parseInt(args[0]);
    String mode = args[1];
    long dbMs = Long.parseLong(System.getProperty("dbMs", "50"));
    ExecutorService executor =
        switch (mode) {
          case "pool200" -> Executors.newFixedThreadPool(200);
          case "unbounded" -> Executors.newCachedThreadPool();
          case "virtual" -> Executors.newVirtualThreadPerTaskExecutor();
          default -> throw new IllegalArgumentException("mode: pool200 | unbounded | virtual");
        };
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 16384);
    server.createContext(
        "/encounters",
        exchange -> {
          try (exchange) {
            byte[] body = readAll(exchange.getRequestBody());
            String json = new String(body, StandardCharsets.UTF_8);
            Matcher p = PATIENT.matcher(json);
            Matcher d = DURATION.matcher(json);
            if (!p.find() || !d.find()) {
              respond(exchange, 400, "{\"error\":\"validation failed\"}");
              return;
            }
            Thread.sleep(dbMs); // ← the blocking JDBC call: this thread waits here
            respond(exchange, 201, "{\"id\":\"" + UUID.randomUUID() + "\",\"patientId\":\"" + p.group(1) + "\",\"status\":\"scheduled\"}");
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
          }
        });
    server.setExecutor(executor);
    server.start();
    System.out.println("EncounterServer (" + Runtime.version() + ") mode=" + mode + " listening on 127.0.0.1:" + port + " pid=" + ProcessHandle.current().pid());
  }

  private static byte[] readAll(InputStream in) throws IOException {
    return in.readNBytes(64 * 1024); // bounded read: the size cap is part of the gate
  }

  private static void respond(HttpExchange exchange, int status, String body) throws IOException {
    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
    exchange.getResponseHeaders().set("Content-Type", "application/json");
    exchange.sendResponseHeaders(status, bytes.length);
    try (OutputStream out = exchange.getResponseBody()) {
      out.write(bytes);
    }
  }
}
