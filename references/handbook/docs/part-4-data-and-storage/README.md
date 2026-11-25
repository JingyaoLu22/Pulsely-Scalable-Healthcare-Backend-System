# Part IV — Data & storage: databases from the disk up

**Goal.** The deepest part of the book, taught bottom-up. Establish the relational model and SQL, treat **data modeling as a discipline**, internalize transactions/ACID/isolation/MVCC, then derive index and engine choice from **storage internals** (pages, WAL, B-tree vs LSM) before going deep on **PostgreSQL**. Then learn **NoSQL thinking** and **MongoDB**, **Redis beyond caching**, and **search infrastructure**. Single-node correctness is mastered here, *before* distribution.

**Milestone.** You can model data correctly across relational and document paradigms; reason precisely about isolation levels and anomalies; read `EXPLAIN` and choose indexes from first principles; operate PostgreSQL in production; and use Redis and a search engine as first-class data tools — choosing each from mechanics, not cargo cult.

**Pulsely increment.** Persistence — a modeled, indexed, transactionally-sound Postgres clinical core; a Mongo RPM (remote-monitoring) firehose; Redis sessions/eligibility cache; a patient/clinical search index; a `SKIP LOCKED` claims/results worker table.

**Chapters**
15. [Relational Foundations: Model, SQL, Keys, Constraints, Joins](ch15-relational-foundations.md)
16. [Data Modeling as a Discipline](ch16-data-modeling-as-a-discipline.md)
17. [Transactions, ACID, Isolation & Concurrency Anomalies](ch17-transactions-acid-isolation.md)
18. [How Databases Store Bytes: Pages, WAL, B-tree vs LSM, OLTP vs OLAP](ch18-how-databases-store-bytes.md)
19. [PostgreSQL Deep Dive](ch19-postgresql-deep-dive.md)
20. [NoSQL Thinking & MongoDB](ch20-nosql-and-mongodb.md)
21. [Redis Beyond Caching](ch21-redis-beyond-caching.md)
22. [Search Infrastructure](ch22-search-infrastructure.md)

