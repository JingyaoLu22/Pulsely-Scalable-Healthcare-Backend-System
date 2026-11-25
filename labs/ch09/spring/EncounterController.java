// Ch 9 Ex 3: Pulsely's POST /encounters as a Spring MVC controller (thread-per-request).
//
// A SKETCH for comparison, NOT compiled or run in this repo: Java/Spring is only a
// comparison lens here, and Spring is not a dependency. The measured stand-in, with
// the same blocking shape on the JDK alone, is labs/ch09/EncounterServer.java.
// Its TypeScript twin is POST /encounters in src/v1/app.ts.
package dev.pulsely.encounters;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.OffsetDateTime;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** Request DTO: Bean Validation annotations are Spring's parse gate (`@Valid` below). */
record CreateEncounterDto(
    @NotNull @Pattern(regexp = "p-\\d{4}") String patientId,
    // Java's java.util.regex is a BACKTRACKING engine too: the same nested-quantifier
    // pattern would ReDoS a request thread here. On the JVM that blocks ONE of ~200
    // threads; on Node it blocks THE thread. Bound + linear pattern, in both runtimes.
    @NotNull @Size(min = 1, max = 500) String reason,
    @NotNull @Min(5) @Max(480) Integer durationMinutes,
    @NotNull OffsetDateTime scheduledFor) {}

/** Response DTO, separate from the entity (no createdBy, no version), like toEncounterResponse(). */
record EncounterResponse(UUID id, String patientId, String reason, int durationMinutes, OffsetDateTime scheduledFor, String status) {}

@RestController
class EncounterController {
  private final JdbcTemplate jdbc;

  EncounterController(JdbcTemplate jdbc) {
    this.jdbc = jdbc;
  }

  @PostMapping("/encounters")
  ResponseEntity<EncounterResponse> create(@Valid @RequestBody CreateEncounterDto dto) {
    // Unknown JSON properties: Spring Boot's Jackson default IGNORES them (FAIL_ON_UNKNOWN_PROPERTIES=false),
    // the opposite of zod's strictObject. Over-posting protection needs
    // spring.jackson.deserialization.fail-on-unknown-properties=true.
    UUID id = UUID.randomUUID();
    // BLOCKING JDBC: this request's thread waits on the database socket. Fine here:
    // another of the connector's ~200 threads serves the next request. With
    // spring.threads.virtual.enabled=true (Boot 3.2+) it is a VIRTUAL thread
    // that unmounts while it waits, and the 200-thread ceiling disappears.
    jdbc.update(
        "INSERT INTO encounters (id, patient_id, reason, duration_minutes, scheduled_for, status) VALUES (?, ?, ?, ?, ?, 'scheduled')",
        id, dto.patientId(), dto.reason(), dto.durationMinutes(), dto.scheduledFor());
    return ResponseEntity.status(201)
        .body(new EncounterResponse(id, dto.patientId(), dto.reason(), dto.durationMinutes(), dto.scheduledFor(), "scheduled"));
  }
}
