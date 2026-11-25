# Part VII — Delivery: testing, containers, cloud, CI/CD

**Goal.** Package, provision, and ship reliably. Testing as change-safety; containers as an *application* of the OS primitives from Part I; cloud/AWS as *rented fundamentals*; and CI/CD + infrastructure-as-code as the automation that makes change safe. Delivery comes only after the system is correct, distributed-aware, secure, and observable.

**Milestone.** You can build a trustworthy test suite (including async/queue flows), containerize a 12-factor app, provision least-privilege AWS infrastructure via IaC, and ship through a gated CI/CD pipeline with zero-downtime deployments and automated rollback.

**Pulsely increment.** Shipped — Testcontainers + contract tests; multi-stage containers; AWS (ECS Fargate, Aurora, ElastiCache, MSK, S3, SQS) in private subnets via Terraform; a canary/blue-green pipeline with expand/contract zero-downtime migrations.

**Chapters**
35. [Testing & Quality Strategy](ch35-testing-and-quality-strategy.md)
36. [Containers & the 12-Factor App](ch36-containers-and-12-factor.md)
37. [Cloud & AWS for Backend Engineers](ch37-cloud-and-aws.md)
38. [CI/CD, Infrastructure as Code & Deployment Strategies](ch38-cicd-iac-deployment.md)

