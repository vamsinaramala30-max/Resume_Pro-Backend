import crypto from 'node:crypto';

/**
 * Curated free authoritative learning resources, beginner-friendly topic summaries,
 * common mistakes, practical exercises, project ideas, and interview tasks across all
 * technical, professional, Business & Management, and General Readiness modules.
 *
 * Strictly zero paid upsells or invented external links.
 */
export const SKILL_LEARNING_RESOURCES = {
  python: {
    resources: [
      { title: 'Python 3 Official Tutorial', url: 'https://docs.python.org/3/tutorial/', provider: 'Python Software Foundation', free: true },
      { title: 'Python Data Structures & stdlib Reference', url: 'https://docs.python.org/3/library/stdtypes.html', provider: 'Python Docs', free: true },
      { title: 'asyncio — Asynchronous I/O Guide', url: 'https://docs.python.org/3/library/asyncio.html', provider: 'Python Docs', free: true },
    ],
    exercises: [
      { topicSlug: 'python-fundamentals', title: 'Rewrite mutable-default helper functions cleanly using `None` guards and test empty invocations.' },
      { topicSlug: 'python-functions-oop', title: 'Implement a memory-lean `@dataclass(slots=True)` record type and benchmark attribute access and `weakref` backlinks.' },
      { topicSlug: 'python-concurrency-perf', title: 'Compare sequential HTTP fetching vs `asyncio.gather` with semaphore rate limiting across 25 URLs.' },
    ],
    projects: [
      'CLI log analyzer streaming 100k+ JSONL lines with generator pipelines in O(1) memory',
      'Async link-health monitor using `asyncio` semaphores and structured CSV reporting',
    ],
    interviewTasks: [
      'Explain why mutable default parameters persist across function calls in Python',
      'Compare generators (`yield`) vs list comprehensions for large stream processing',
      'Discuss GIL constraints on CPU-bound threads vs `multiprocessing` and I/O concurrency',
    ],
  },
  java: {
    resources: [
      { title: 'Dev.java Official Java Learning Portal', url: 'https://dev.java/learn/', provider: 'Oracle Dev.java', free: true },
      { title: 'Java Collections Framework Overview', url: 'https://docs.oracle.com/javase/8/docs/technotes/guides/collections/overview.html', provider: 'Oracle Java Docs', free: true },
      { title: 'Java Memory Model & Concurrency Guide', url: 'https://docs.oracle.com/javase/tutorial/essential/concurrency/', provider: 'Oracle Java Tutorials', free: true },
    ],
    exercises: [
      { topicSlug: 'java-oop-jvm', title: 'Implement an immutable value object overriding `equals`, `hashCode`, and defensive list copying cleanly.' },
      { topicSlug: 'java-collections-streams', title: 'Replace nested shared `ArrayList` loops with thread-safe `Collectors.groupingBy` pipelines.' },
      { topicSlug: 'java-concurrency', title: 'Refactor a shared counter + multi-service aggregator onto `AtomicInteger` and a dedicated bounded `ExecutorService`.' },
    ],
    projects: [
      'Concurrent REST webhook dispatcher using bounded `ExecutorService` and idempotent retry backoff',
      'Custom in-memory LRU cache implementing generic generics + `LinkedHashMap` ordering invariants',
    ],
    interviewTasks: [
      'Explain why breaking the `equals()`/`hashCode()` contract corrupts `HashSet` and `HashMap` lookups',
      'Distinguish `volatile` visibility guarantees from atomicity under `count++`',
      'Explain why blocking I/O should never share `ForkJoinPool.commonPool()`',
    ],
  },
  c: {
    resources: [
      { title: 'cppreference C Standard Library Reference', url: 'https://en.cppreference.com/w/c', provider: 'cppreference.com', free: true },
      { title: 'SEI CERT C Coding Standard (Free Online)', url: 'https://wiki.sei.cmu.edu/confluence/display/c/SEI+CERT+C+Coding+Standard', provider: 'Carnegie Mellon SEI', free: true },
    ],
    exercises: [
      { topicSlug: 'c-pointers-memory', title: 'Implement a safe dynamic array wrapper checking `realloc` failures via a temporary pointer.' },
      { topicSlug: 'c-strings-arrays', title: 'Write bounds-checked string concatenation using `snprintf` and explicit `strlen + 1` capacity assertions.' },
      { topicSlug: 'c-ub-systems', title: 'Refactor signed integer addition checks to validate `b > INT_MAX - a` before adding and compile with `-fsanitize=undefined`.' },
    ],
    projects: [
      'Safe ring-buffer circular queue in C99 verified clean under AddressSanitizer (`-fsanitize=address,undefined`)',
      'Zero-copy binary packet header reader using `memcpy` instead of unaligned pointer casts',
    ],
    interviewTasks: [
      'Explain why `buf = realloc(buf, size)` leaks memory when allocation fails',
      'Walk through pointer arithmetic scaling and null-terminator byte sizing in C strings',
      'Describe strict aliasing and signed integer overflow Undefined Behavior',
    ],
  },
  cpp: {
    resources: [
      { title: 'cppreference C++ Reference', url: 'https://en.cppreference.com/w/cpp', provider: 'cppreference.com', free: true },
      { title: 'C++ Core Guidelines', url: 'https://isocpp.github.io/CppCoreGuidelines/CppCoreGuidelines', provider: 'ISO C++ Foundation', free: true },
    ],
    exercises: [
      { topicSlug: 'cpp-raii-ownership', title: 'Replace manual `new`/`delete` pointers inside a resource manager class with `std::unique_ptr` cleanly.' },
      { topicSlug: 'cpp-stl-algorithms', title: 'Benchmark `vector::reserve` + `std::count_if` cleanly on 1M integers avoiding iterator invalidation.' },
      { topicSlug: 'cpp-modern-semantics', title: 'Implement Rule-of-Five `noexcept` move constructors and test `std::vector` reallocation behavior.' },
    ],
    projects: [
      'RAII scoped file/socket guard with move-only ownership (`std::unique_ptr` custom deleter)',
      'Word frequency index built with `std::string_view` slices referencing an immutable text arena',
    ],
    interviewTasks: [
      'Explain why base classes with virtual methods need virtual destructors',
      'Explain why `return std::move(local)` defeats NRVO / copy elision',
      'Demonstrate dangling `std::string_view` bugs and safe lifetime patterns',
    ],
  },
  javascript: {
    resources: [
      { title: 'MDN JavaScript Guide', url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide', provider: 'MDN Web Docs', free: true },
      { title: 'JavaScript.info Modern Tutorial', url: 'https://javascript.info/', provider: 'JavaScript.info', free: true },
    ],
    exercises: [
      { topicSlug: 'js-scope-closures', title: 'Fix closure-in-loop counter bugs using block-scoped `let` and closure factory wrappers.' },
      { topicSlug: 'js-async-event-loop', title: 'Build a `Promise.allSettled` batch runner mapping fulfilled vs rejected results cleanly.' },
      { topicSlug: 'js-objects-dom', title: 'Audit a deep-merge helper against `__proto__` prototype pollution using `Object.create(null)` or key blocklists.' },
    ],
    projects: [
      'Resilient client fetch utility supporting `AbortController` timeouts, retries, and clean error states',
      'Schema-validated local-first form autosave engine using `structuredClone` safely',
    ],
    interviewTasks: [
      'Trace synchronous code vs microtasks (`Promise.then`) vs macrotasks (`setTimeout`) order',
      'Compare `Promise.all`, `Promise.allSettled`, `Promise.race`, and `Promise.any`',
      'Explain Temporal Dead Zone (`const`/`let`) and prototype pollution defenses',
    ],
  },
  typescript: {
    resources: [
      { title: 'TypeScript Official Handbook', url: 'https://www.typescriptlang.org/docs/handbook/intro.html', provider: 'Microsoft TypeScript', free: true },
      { title: 'TypeScript Type Narrowing Guide', url: 'https://www.typescriptlang.org/docs/handbook/2/narrowing.html', provider: 'TypeScript Docs', free: true },
    ],
    exercises: [
      { topicSlug: 'ts-types-narrowing', title: 'Replace `any` webhook decoders with `unknown` + exhaustive discriminated union validators.' },
      { topicSlug: 'ts-generics-utility', title: 'Author generic `ApiResult<T>` wrappers using `Pick`, `Omit`, and user-defined type predicates (`x is T`).' },
      { topicSlug: 'ts-advanced-safety', title: 'Enable `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` and fix all surfaced edge cases.' },
    ],
    projects: [
      'End-to-end typed REST client with runtime validation narrowing `unknown` JSON responses safely',
      'State machine model in TypeScript eliminating impossible UI states via discriminated unions',
    ],
    interviewTasks: [
      'Explain `unknown` vs `any` vs `{}` vs `Record<string, unknown>`',
      'Demonstrate `satisfies` + `as const` to validate structure without widening literal types',
      'Compare compile-time `Readonly<T>` vs runtime immutability guarantees',
    ],
  },
  react: {
    resources: [
      { title: 'React Official Documentation (Learn)', url: 'https://react.dev/learn', provider: 'React Team', free: true },
      { title: 'You Might Not Need an Effect', url: 'https://react.dev/learn/you-might-not-need-an-effect', provider: 'React Docs', free: true },
    ],
    exercises: [
      { topicSlug: 'react-state-rendering', title: 'Eliminate redundant `useState` + `useEffect` derived state by computing filtered lists directly or via `useMemo`.' },
      { topicSlug: 'react-hooks-effects', title: 'Add `AbortController` cleanup to a search effect preventing stale response race conditions.' },
      { topicSlug: 'react-perf-a11y', title: 'Split high-frequency toast context from auth context and wrap heavy previews with `useDeferredValue`.' },
    ],
    projects: [
      'Accessible searchable data table implementing keyboard focus navigation and error boundaries',
      'Live document preview editor keeping typing responsive via `useDeferredValue` and memoized sections',
    ],
    interviewTasks: [
      'Explain why array index `key={i}` breaks controlled inputs during reorder/insert',
      'Walk through functional updater `setCount((c) => c + 1)` vs stale closure state batching',
      'Explain React Error Boundaries limitations with async/event handlers',
    ],
  },
  nodejs: {
    resources: [
      { title: 'Node.js Official Guides', url: 'https://nodejs.org/en/learn', provider: 'OpenJS Foundation', free: true },
      { title: 'Express Production Best Practices', url: 'https://expressjs.com/en/advanced/best-practice-security.html', provider: 'ExpressJS Docs', free: true },
    ],
    exercises: [
      { topicSlug: 'node-runtime-streams', title: 'Refactor buffered file endpoints to async `stream.pipeline` with proper error destruction.' },
      { topicSlug: 'node-express-apis', title: 'Add parameterized query checks, explicit validation status codes, and async error forwarding middleware.' },
      { topicSlug: 'node-security-prod', title: 'Implement `crypto.timingSafeEqual` webhook signature checks and graceful `SIGTERM` HTTP server drain.' },
    ],
    projects: [
      'Rate-limited REST microservice behind proxy (`trust proxy`, Helmet, graceful shutdown, health check)',
      'Streaming CSV-to-JSON transform CLI using `stream.pipeline` with backpressure safety',
    ],
    interviewTasks: [
      'Explain event-loop blocking risks of sync `fs.*Sync` and heavy CPU bcrypt work',
      'Compare `.pipe()` vs `stream.pipeline()` error and file-descriptor handling',
      'Design constant-time secret verification and proxy-aware API rate limiting',
    ],
  },
  sql: {
    resources: [
      { title: 'PostgreSQL Official Documentation', url: 'https://www.postgresql.org/docs/current/tutorial.html', provider: 'PostgreSQL Global Dev Group', free: true },
      { title: 'Use The Index, Luke — Free SQL Indexing Guide', url: 'https://use-the-index-luke.com/', provider: 'Markus Winand', free: true },
    ],
    exercises: [
      { topicSlug: 'sql-joins-agg', title: 'Convert broken `LEFT JOIN ... WHERE right.col = ...` queries so unmatched left rows stay preserved.' },
      { topicSlug: 'sql-windows-cte', title: 'Write Top-N-per-group queries cleanly using `DENSE_RANK() OVER (PARTITION BY ...)` inside a CTE.' },
      { topicSlug: 'sql-indexes-tx', title: 'Add partial indexes (`WHERE status = \'in_progress\'`) and analyze execution plans with `EXPLAIN (ANALYZE, BUFFERS)`.' },
    ],
    projects: [
      'Double-entry idempotent ledger schema in PostgreSQL using `SELECT ... FOR UPDATE` and unique constraints',
      'Zero-downtime expand-and-contract PostgreSQL migration script for a large active table',
    ],
    interviewTasks: [
      'Compare `WHERE` vs `HAVING` vs window functions (`ROW_NUMBER`, `RANK`, `DENSE_RANK`)',
      'Explain PostgreSQL `NULL` three-valued logic (`col IS NULL` vs `= NULL`)',
      'Walk through preventing race-condition double inserts via `FOR UPDATE` + `UNIQUE` constraints',
    ],
  },
  'system-design': {
    resources: [
      { title: 'AWS Well-Architected Reliability Pillar (Free)', url: 'https://docs.aws.amazon.com/wellarchitected/latest/reliability-pillar/welcome.html', provider: 'AWS Docs', free: true },
      { title: 'Martin Fowler — Microservices & Patterns', url: 'https://martinfowler.com/architecture/', provider: 'Martin Fowler', free: true },
    ],
    exercises: [
      { topicSlug: 'sd-caching-scaling', title: 'Design tenant-scoped Redis cache-aside keys with explicit TTL and write invalidation hooks.' },
      { topicSlug: 'sd-data-consistency', title: 'Diagram a Transactional Outbox table + relay worker avoiding DB/queue dual-write drift.' },
      { topicSlug: 'sd-resilience-async', title: 'Design a 202 Accepted background job flow with idempotency keys, circuit breakers, and jittered retries.' },
    ],
    projects: [
      'Architecture RFC designing an idempotent payment/assessment webhook processor using Transactional Outbox',
      'Latency & availability budget spreadsheet modeling Multi-AZ, read-your-writes routing, and cache hit ratios',
    ],
    interviewTasks: [
      'How do you prevent read-after-write stale reads when read replicas lag?',
      'Design an idempotent retry + circuit breaker pipeline for flaky third-party APIs',
      'Analyze hot-partition sharding mitigation using compound hash keys',
    ],
  },
  'ai-ml': {
    resources: [
      { title: 'Scikit-Learn User Guide', url: 'https://scikit-learn.org/stable/user_guide.html', provider: 'scikit-learn', free: true },
      { title: 'Google Machine Learning Crash Course (Free)', url: 'https://developers.google.com/machine-learning/crash-course', provider: 'Google Developers', free: true },
    ],
    exercises: [
      { topicSlug: 'aiml-fundamentals', title: 'Plot learning curves diagnosing high-bias vs high-variance models and apply L2 regularization.' },
      { topicSlug: 'aiml-evaluation', title: 'Move preprocessing `StandardScaler` inside `sklearn.pipeline.Pipeline` to fix CV target leakage.' },
      { topicSlug: 'aiml-applied-llm', title: 'Compute Precision-Recall AUC on 0.5%-positive imbalanced data and isolate untrusted RAG inputs.' },
    ],
    projects: [
      'Leak-free scikit-learn classification pipeline evaluated on PR-AUC & stratified cross-validation',
      'Grounded RAG evaluation harness measuring retrieval recall@k and indirect prompt-injection boundaries',
    ],
    interviewTasks: [
      'Why does accuracy fail on heavily imbalanced fraud/churn classifiers?',
      'Explain ROC-AUC probabilistically and diagnose train/test data leakage inside preprocessing',
      'Explain `1 / sqrt(d_k)` attention scaling and RAG indirect prompt injection mitigation',
    ],
  },
  'data-science': {
    resources: [
      { title: 'Pandas Official Getting Started & User Guide', url: 'https://pandas.pydata.org/docs/user_guide/index.html', provider: 'Pandas Project', free: true },
      { title: 'Seeing Theory: Visual Introduction to Probability & Statistics', url: 'https://seeing-theory.brown.edu/', provider: 'Brown University', free: true },
    ],
    exercises: [
      { topicSlug: 'ds-stats-probability', title: 'Compare mean vs median sensitivity under skewed outliers and compute Bayes positive predictive value.' },
      { topicSlug: 'ds-experiments', title: 'Calculate sample power and apply Benjamini-Hochberg FDR adjustment across 20 experiment variants.' },
      { topicSlug: 'ds-wrangling-features', title: 'Rewrite slow Pandas boolean masking (`and` -> `&`) and build clean `.groupby().agg(["count", "mean"])` summaries.' },
    ],
    projects: [
      'Experiment analyzer notebook detecting Simpson’s Paradox across stratified funnel cohorts',
      'Automated exploratory data quality auditor flagging sentinel nulls, duplicates, and skewed features',
    ],
    interviewTasks: [
      'Interpret `p-value = 0.03` accurately without falling for inverse-probability fallacies',
      'Solve a base-rate Bayes theorem diagnostic example step-by-step',
      'Explain why running 20 uncorrected hypothesis tests inflates false positives to ~64%',
    ],
  },
  cloud: {
    resources: [
      { title: 'Kubernetes Documentation (Free)', url: 'https://kubernetes.io/docs/home/', provider: 'CNCF / Kubernetes', free: true },
      { title: 'Cloudflare Learning Center (DNS, CDN, Zero Trust)', url: 'https://www.cloudflare.com/learning/', provider: 'Cloudflare', free: true },
    ],
    exercises: [
      { topicSlug: 'cloud-iam-network', title: 'Audit sample IAM JSON policies replacing `*:*` wildcards with resource-scoped least privilege.' },
      { topicSlug: 'cloud-compute-storage', title: 'Compare private-bucket short-lived signed URLs vs unsafe public UUID bucket patterns.' },
      { topicSlug: 'cloud-reliability-cost', title: 'Calculate serial vs redundant composite SLA percentages and add readiness probes + PgBouncer pooling.' },
    ],
    projects: [
      'Production deployment checklist documenting private storage URLs, PgBouncer pooling, and SIGTERM drain',
      'Cloud FinOps telemetry blueprint setting log retention policies and CDN egress offloading',
    ],
    interviewTasks: [
      'Compare Multi-AZ synchronous resilience vs Multi-Region disaster recovery trade-offs',
      'Explain why rolling container deploys emit HTTP 502s without readiness drain delays',
      'Solve serverless connection exhaustion cleanly with transaction poolers',
    ],
  },
  'git-devops': {
    resources: [
      { title: 'Pro Git Book (Official Free Edition)', url: 'https://git-scm.com/book/en/v2', provider: 'Git Project', free: true },
      { title: 'Docker Best Practices Documentation', url: 'https://docs.docker.com/build/building/best-practices/', provider: 'Docker Docs', free: true },
    ],
    exercises: [
      { topicSlug: 'devops-git', title: 'Practice `git revert`, `git reflog` recovery, and `git bisect` on a local sandbox repo.' },
      { topicSlug: 'devops-containers', title: 'Optimize a Node Dockerfile ordering `package*.json` cache layers cleanly and switching to non-root `USER`.' },
      { topicSlug: 'devops-cicd', title: 'Harden a GitHub Actions PR workflow using `pull_request`, read-only `permissions`, and intermediate `env:` vars.' },
    ],
    projects: [
      'Minimal multi-stage non-root production Dockerfile with signal-safe `CMD ["node", "server.js"]`',
      'Secure CI workflow verifying lint, tests, audit, and expand-and-contract migration compatibility checks',
    ],
    interviewTasks: [
      'Why use `git revert` instead of `git push --force` on shared branches?',
      'Walk through zero-downtime Blue-Green schema migrations without breaking draining `v1` pods',
      'Explain why `CMD npm start` drops container `SIGTERM` shutdown signals',
    ],
  },
  cybersecurity: {
    resources: [
      { title: 'OWASP Cheat Sheet Series (Free)', url: 'https://cheatsheetseries.owasp.org/', provider: 'OWASP Foundation', free: true },
      { title: 'OWASP Top 10 Web Application Risks', url: 'https://owasp.org/www-project-top-ten/', provider: 'OWASP Foundation', free: true },
    ],
    exercises: [
      { topicSlug: 'sec-web-owasp', title: 'Refactor dynamic string SQL concatenation into parameterized queries and validate `http:`/`https:` URLs cleanly.' },
      { topicSlug: 'sec-auth-crypto', title: 'Audit JWT validation checks enforcing explicit `algorithms` allowlists and hashed expiring OTP tokens.' },
      { topicSlug: 'sec-incident-hardening', title: 'Lock down Postgres `SECURITY DEFINER` RPCs and design DNS-resolved private IP SSRF blocklists.' },
    ],
    projects: [
      'Express SSRF + URL sanitization security module preventing `169.254.169.254` metadata and `javascript:` XSS',
      'OTP & rate-limit security audit test harness verifying hashed storage, lockout, and token revocation',
    ],
    interviewTasks: [
      'Explain IDOR vs broken authentication and how server-side `user_id` ownership fixes both',
      'Trace an SSRF metadata attack and multi-layer DNS/IP allowlist defense',
      'Explain `SECURITY DEFINER` privilege escalation risks inside PostgreSQL / Supabase',
    ],
  },
  'ui-ux': {
    resources: [
      { title: 'W3C WAI WCAG 2.1 Quick Reference', url: 'https://www.w3.org/WAI/WCAG21/quickref/', provider: 'W3C WAI', free: true },
      { title: 'web.dev Accessible & Responsive Design Guides', url: 'https://web.dev/learn/accessibility/', provider: 'Google web.dev', free: true },
    ],
    exercises: [
      { topicSlug: 'uiux-accessibility', title: 'Audit form errors pairing visible text + icons + `aria-describedby` + >=4.5:1 color contrast.' },
      { topicSlug: 'uiux-heuristics-layout', title: 'Verify interactive targets >=44×44px, >=16px mobile inputs, and zero horizontal scroll at 320px/375px.' },
      { topicSlug: 'uiux-research-flows', title: 'Write non-leading usability test tasks avoiding fake placeholder dashboard metrics.' },
    ],
    projects: [
      'WCAG AA accessible modal + mobile drawer component supporting `Escape`, focus trap, and `prefers-reduced-motion`',
      'Dual-theme semantic CSS token palette audited cleanly at 200% zoom across mobile and desktop',
    ],
    interviewTasks: [
      'List all four keyboard & focus behaviors required for an accessible WAI-ARIA modal dialog',
      'Explain why semantic design tokens beat hardcoded palette hex values across dark/light themes',
      'Why must dashboards display honest pending empty states rather than placeholder readiness percentages?',
    ],
  },
  communication: {
    resources: [
      { title: 'Google Technical Writing Courses (Free)', url: 'https://developers.google.com/tech-writing', provider: 'Google Developers', free: true },
      { title: 'Plain Language Guidelines', url: 'https://www.plainlanguage.gov/guidelines/', provider: 'plainlanguage.gov', free: true },
    ],
    exercises: [
      { topicSlug: 'comm-clarity-writing', title: 'Rewrite three verbose status emails into BLUF structure with clear decision, evidence, and owner.' },
      { topicSlug: 'comm-stakeholders', title: 'Draft a 1-page RFC comparing two architectural options using neutral criteria and rollback notes.' },
      { topicSlug: 'comm-feedback-conflict', title: 'Convert three abrupt PR comments into specific, actionable, impact-framed code review feedback.' },
    ],
    projects: [
      'Engineering RFC & incident postmortem template emphasizing safeguards, timelines, and blameless learning',
      'Portfolio impact rewrite turning vague duty bullets into truthful mechanism + verified outcome statements',
    ],
    interviewTasks: [
      'Walk through a difficult technical disagreement and how RFC criteria created alignment',
      'How do you communicate a delayed launch transparently while offering options and trade-offs?',
      'Describe the elements of a constructive code review vs an adversarial nitpick',
    ],
  },
  'problem-solving': {
    resources: [
      { title: 'Google SRE Book — Effective Troubleshooting (Free)', url: 'https://sre.google/sre-book/effective-troubleshooting/', provider: 'Google SRE', free: true },
    ],
    exercises: [
      { topicSlug: 'ps-decomposition', title: 'Break an ambiguous feature launch into a MECE tree separating UI, API, schema, security, and telemetry.' },
      { topicSlug: 'ps-root-cause', title: 'Practice binary-search debugging on a simulated save failure (isolating client state vs 4xx/5xx vs DB).' },
      { topicSlug: 'ps-prioritization', title: 'Rank 5 competing pre-demo tickets cleanly separating reversible two-way vs irreversible one-way choices.' },
    ],
    projects: [
      'Structured troubleshooting runbook classifying HTTP errors, race conditions, and cache/replica lag hypotheses',
      'Estimation & risk spike breakdown splitting a complex deliverable into verifiable vertical slices',
    ],
    interviewTasks: [
      'Walk through diagnosing a rare 1-in-500 request production bug you cannot reproduce locally',
      'Apply Amdahl’s Law cleanly before deciding where to spend optimization effort',
      'Distinguish reversible two-way decisions from irreversible one-way decisions in sprint planning',
    ],
  },
  'leadership-collaboration': {
    resources: [
      { title: 'Google re:Work — Psychological Safety & Team Effectiveness (Free)', url: 'https://rework.withgoogle.com/', provider: 'Google re:Work', free: true },
    ],
    exercises: [
      { topicSlug: 'lead-ownership', title: 'Draft a clear bug escalation + mitigation summary when encountering broken adjacent module flows.' },
      { topicSlug: 'lead-mentoring', title: 'Prepare an onboarding checklist paired with psychologically safe code review agreements for new teammates.' },
      { topicSlug: 'lead-agile-decisions', title: 'Design a contract-first API agreement allowing frontend and backend engineers to develop in parallel.' },
    ],
    projects: [
      'Service ownership charter defining primary team SLAs, on-call rotation, RFC workflow, and escalation paths',
      'Sprint retrospective action tracker focusing on concrete owner-assigned systemic improvements',
    ],
    interviewTasks: [
      'Give an example of "Disagree and Commit" in practice during an engineering roadmap decision',
      'How do you unblock cross-team parallel work using clear API schemas and realistic milestones?',
      'Describe how to eliminate single points of failure ("knowledge hoarding") within a growing squad',
    ],
  },
  'product-management': {
    resources: [
      { title: 'Atlassian Agile & Product Prioritization Guides (Free)', url: 'https://www.atlassian.com/agile/product-management', provider: 'Atlassian', free: true },
    ],
    exercises: [
      { topicSlug: 'pm-discovery-prioritization', title: 'Score 5 roadmap initiatives using RICE/impact-vs-effort with explicit user evidence.' },
      { topicSlug: 'pm-metrics-experiments', title: 'Define North Star metrics paired with guardrail metrics to prevent local optimization.' },
    ],
    projects: [
      '1-page Product Requirements Doc (PRD) scoping user problem, non-goals, success metrics, and rollout risks',
    ],
    interviewTasks: [
      'How do you say no to high-visibility stakeholder requests backed by user research?',
    ],
  },
  'agile-delivery': {
    resources: [
      { title: 'The Scrum Guide (Official Free Edition)', url: 'https://scrumguides.org/scrum-guide.html', provider: 'ScrumGuides.org', free: true },
    ],
    exercises: [
      { topicSlug: 'agile-planning-flow', title: 'Slice a multi-week epic cleanly into vertical testable weekly deliverables.' },
    ],
    projects: [
      'Team definition-of-done & sprint risk escalation playbook',
    ],
    interviewTasks: [
      'Compare throughput/cycle-time flow metrics vs story-point velocity abuse',
    ],
  },
  'business-strategy': {
    resources: [
      { title: 'SBA Business Guide (Free)', url: 'https://www.sba.gov/business-guide', provider: 'U.S. Small Business Administration', free: true },
    ],
    exercises: [
      { topicSlug: 'biz-unit-economics', title: 'Model CAC, LTV, gross margin, and payback period sensitivity on a sample SaaS funnel.' },
    ],
    projects: [
      'Unit-economics & break-even sensitivity sheet for a hypothetical B2B product launch',
    ],
    interviewTasks: [
      'Explain why high top-line revenue growth with negative gross margins accelerates insolvency',
    ],
  },
  'general-knowledge': {
    resources: [
      { title: 'Khan Academy Humanities & STEM Fundamentals (Free)', url: 'https://www.khanacademy.org/', provider: 'Khan Academy', free: true },
      { title: 'MIT OpenCourseWare Free Foundations', url: 'https://ocw.mit.edu/', provider: 'MIT OCW', free: true },
    ],
    exercises: [
      { topicSlug: 'gk-science-history', title: 'Review core scientific measurement units, Earth/physical laws, and constitutional milestones.' },
    ],
    projects: [],
    interviewTasks: [
      'Synthesize clear foundational facts accurately without conflating time-sensitive statistics',
    ],
  },
  'current-affairs': {
    resources: [
      { title: 'World Bank Open Data & Research', url: 'https://data.worldbank.org/', provider: 'World Bank', free: true },
      { title: 'UNESCO & UN Official News', url: 'https://news.un.org/', provider: 'United Nations', free: true },
      { title: 'NIST AI Risk Management Framework', url: 'https://www.nist.gov/itl/ai-risk-management-framework', provider: 'NIST', free: true },
    ],
    exercises: [
      { topicSlug: 'ca-global-policy-tech', title: 'Verify policy effective dates cleanly from primary institutional standards documentation.' },
    ],
    projects: [],
    interviewTasks: [
      'Verify source attribution, publication date, and applicability window before citing current events',
    ],
  },
  'logical-reasoning': {
    resources: [
      { title: 'Khan Academy Logic & Proofs', url: 'https://www.khanacademy.org/', provider: 'Khan Academy', free: true },
    ],
    exercises: [
      { topicSlug: 'lr-deduction-sequences', title: 'Practice syllogisms, contrapositives (`if P then Q` <-> `if not Q then not P`), and seating arrangements.' },
    ],
    projects: [],
    interviewTasks: [
      'Walk step-by-step through eliminating impossible cases cleanly without guessing',
    ],
  },
  'numerical-aptitude': {
    resources: [
      { title: 'Khan Academy Arithmetic, Ratios & Percentages', url: 'https://www.khanacademy.org/math/arithmetic', provider: 'Khan Academy', free: true },
    ],
    exercises: [
      { topicSlug: 'na-ratios-percentages', title: 'Drill successive percentage changes, base-rate ratios, weighted averages, and rate-time-work word problems.' },
    ],
    projects: [],
    interviewTasks: [
      'Verify quick sanity bounds cleanly (e.g. a +20% then -20% change yields 96%, never 100%)',
    ],
  },
  'data-interpretation': {
    resources: [
      { title: 'Statistics & Data Literacy — Khan Academy', url: 'https://www.khanacademy.org/math/statistics-probability', provider: 'Khan Academy', free: true },
    ],
    exercises: [
      { topicSlug: 'di-tables-charts', title: 'Practice reading dual-axis charts, percentage-point vs relative % deltas, and weighted cohort tables.' },
    ],
    projects: [],
    interviewTasks: [
      'Spot truncated y-axes, missing denominators, and percentage-point confusion in summary charts',
    ],
  },
  'analytical-thinking': {
    resources: [
      { title: 'OpenStax Critical Thinking & Logic Resources', url: 'https://openstax.org/', provider: 'OpenStax', free: true },
    ],
    exercises: [
      { topicSlug: 'at-assumptions-causality', title: 'Separate correlation from confounding variables and spot survivorship bias in sample stories.' },
    ],
    projects: [],
    interviewTasks: [
      'Identify hidden assumptions and falsifiable counterexamples inside ambiguous business arguments',
    ],
  },
  'workplace-communication': {
    resources: [
      { title: 'Plain Language Professional Writing Guide', url: 'https://www.plainlanguage.gov/guidelines/', provider: 'plainlanguage.gov', free: true },
    ],
    exercises: [
      { topicSlug: 'wc-clarity-etiquette', title: 'Draft concise upward stakeholder updates, inclusive meeting recaps, and constructive disagreement notes.' },
    ],
    projects: [],
    interviewTasks: [
      'Demonstrate tactful alignment across non-technical stakeholders under conflicting deadlines',
    ],
  },
  'digital-literacy': {
    resources: [
      { title: 'NIST Phishing & Cybersecurity Basics (Free)', url: 'https://www.cisa.gov/secure-our-world', provider: 'CISA Secure Our World', free: true },
      { title: 'EFF Surveillance Self-Defense Basics', url: 'https://ssd.eff.org/', provider: 'EFF', free: true },
    ],
    exercises: [
      { topicSlug: 'dl-security-privacy', title: 'Inspect real domain typosquatting indicators, phishing URLs, MFA strengths, and PII privacy hygiene.' },
    ],
    projects: [],
    interviewTasks: [
      'Identify spoofed sender domains, credential harvesting links, and unsafe public Wi-Fi habits',
    ],
  },
  'situational-judgement': {
    resources: [
      { title: 'OSHA / EEOC Workplace Ethics & Ethics Training Overviews', url: 'https://www.eeoc.gov/', provider: 'Public Workplace Standards', free: true },
    ],
    exercises: [
      { topicSlug: 'sjt-ethics-teamwork', title: 'Evaluate ambiguous workplace dilemmas balancing integrity, client honesty, confidentiality, and fairness.' },
    ],
    projects: [],
    interviewTasks: [
      'Explain your ethical reasoning process when speed conflicts with compliance or honest reporting',
    ],
  },
};

const TOPIC_BEGINNER_GUIDES = {
  // Technical fallback summaries
  'python-fundamentals': {
    summary: 'Python passes object references cleanly: mutable containers like lists/dicts share underlying memory unless explicitly copied, while tuples and strings stay immutable.',
    mistakes: ['Using a mutable list `[]` as a default argument', 'Mutating a list while iterating directly over it'],
    example: 'def append_item(val, target=None):\n    target = [] if target is None else target\n    target.append(val)\n    return target',
  },
  'python-functions-oop': {
    summary: 'Python functions, decorators, generators, and `__slots__` optimize clarity, lazy evaluation, and per-instance memory usage.',
    mistakes: ['Materializing giant `[x for x in range(10**7)]` lists instead of generators', 'Forgetting `@functools.wraps` on decorators'],
    example: 'total = sum(x * x for x in range(10_000))  # lazy generator, O(1) memory',
  },
  'python-concurrency-perf': {
    summary: 'I/O-bound workloads overlap network wait cleanly with `asyncio` or threads, while CPU-bound workloads bypass the GIL via `multiprocessing` or native extensions.',
    mistakes: ['Holding module-level cyclic references cleanly without `weakref` or bounds', 'Spawning dozens of processes per web request for network I/O'],
    example: 'results = await asyncio.gather(*(fetch(url) for url in urls))',
  },
};

function buildDefaultDistractorRationales(q) {
  const rationales = {};
  const opts = Array.isArray(q.options) ? q.options : [];
  if (!opts.length) return rationales;

  const isMulti = q.questionType === 'multi_select';
  const correctSet = new Set(
    isMulti
      ? (q.answerKey?.correctOptionIds || [])
      : q.answerKey?.correctOptionId
        ? [q.answerKey.correctOptionId]
        : []
  );

  const summaryRule = String(q.explanation || '').trim() || 'Follow the core concept tested in this question.';
  for (const opt of opts) {
    const id = String(opt.id);
    if (!correctSet.has(id)) {
      rationales[id] = `Incorrect choice ("${opt.text}"): ${summaryRule}`;
    } else if (isMulti) {
      rationales[id] = `Valid requirement: "${opt.text}" directly satisfies one of the required core principles.`;
    }
  }
  return rationales;
}

function buildDefaultPracticeQuestion(q, topicName) {
  if (q.questionType === 'mcq' || q.questionType === 'scenario') {
    const correctOpt = (q.options || []).find((o) => o.id === q.answerKey?.correctOptionId);
    return {
      prompt: `Quick reinforcement (${topicName}): Which takeaway accurately reinforces the rule from Q: "${String(q.prompt).slice(0, 90)}${q.prompt.length > 90 ? '...' : ''}"?`,
      options: [
        { id: 'p1', text: correctOpt?.text || String(q.explanation || '').slice(0, 140) },
        { id: 'p2', text: 'Rely on assumptions or skip validation checks whenever local happy paths appear to work.' },
        { id: 'p3', text: 'Hardcode static shortcuts that bypass standard safety boundaries to save implementation steps.' },
      ],
      correctOptionId: 'p1',
      explanation: `Correct reinforcement: ${q.explanation || correctOpt?.text || ''}`,
      ungradedNotice: 'Ungraded practice check for learning reinforcement only — does not affect your assessment score.',
    };
  }
  return {
    prompt: `Self-check (${topicName}): Before revisiting this topic, what is the primary safeguard emphasized in this question?`,
    options: [
      { id: 'p1', text: String(q.explanation || '').slice(0, 160) || `Follow verified ${topicName} principles and test edge cases.` },
      { id: 'p2', text: 'Leave boilerplate/comments unchanged or skip edge-case boundary tests.' },
      { id: 'p3', text: 'Skip input validation and error handling when inputs appear trusted.' },
    ],
    correctOptionId: 'p1',
    explanation: q.explanation || `Verify edge cases and apply core ${topicName} standards consistently.`,
    ungradedNotice: 'Ungraded practice check for learning reinforcement only — does not affect your assessment score.',
  };
}

export function buildLearningPacketForQuestion(question = {}, topicMeta = {}, skillMeta = {}) {
  const skillSlug = question.skillSlug || skillMeta?.slug || '';
  const topicSlug = question.topicSlug || topicMeta?.slug || '';
  const topicName = topicMeta?.name || topicSlug || 'Core Topic';
  const skillGuide = SKILL_LEARNING_RESOURCES[skillSlug] || { resources: [], exercises: [], projects: [], interviewTasks: [] };
  const topicGuide = TOPIC_BEGINNER_GUIDES[topicSlug] || null;

  const distractorRationales =
    question.distractorRationales && Object.keys(question.distractorRationales).length > 0
      ? question.distractorRationales
      : buildDefaultDistractorRationales(question);

  const conceptSummary =
    String(question.conceptSummary || '').trim() ||
    topicGuide?.summary ||
    (topicMeta?.description
      ? `${topicName}: ${topicMeta.description}. ${String(question.explanation || '').split('.')[0]}.`
      : `${topicName}: ${String(question.explanation || '').trim()}`);

  const commonMistakes =
    Array.isArray(question.commonMistakes) && question.commonMistakes.length > 0
      ? question.commonMistakes
      : topicGuide?.mistakes || [
          ...(Array.isArray(question.options) && !question.answerKey?.correctOptionIds
            ? (question.options || [])
                .filter((o) => o.id !== question.answerKey?.correctOptionId)
                .slice(0, 2)
                .map((o) => `Assuming: "${o.text}"`)
            : [`Skipping validation of edge cases in ${topicName}`]),
        ];

  const practicalExample =
    String(question.practicalExample || '').trim() ||
    question.answerKey?.referenceSolution ||
    question.answerKey?.referenceAnswer ||
    question.codeSnippet ||
    topicGuide?.example ||
    String(question.explanation || '');

  const practiceQuestion =
    question.practiceQuestion && question.practiceQuestion.prompt
      ? question.practiceQuestion
      : buildDefaultPracticeQuestion(question, topicName);

  const learningResources =
    Array.isArray(question.learningResources) && question.learningResources.length > 0
      ? question.learningResources
      : (skillGuide.resources || []).slice(0, 3);

  return {
    distractorRationales,
    conceptSummary,
    commonMistakes,
    practicalExample,
    practiceQuestion,
    learningResources,
    topicReference: {
      slug: topicSlug,
      name: topicName,
      description: topicMeta?.description || '',
      skillSlug,
      skillName: skillMeta?.name || '',
    },
  };
}

export function computeQuestionContentHash(q) {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        key: q.key,
        prompt: q.prompt,
        difficulty: q.difficulty,
        questionType: q.questionType,
        options: q.options || [],
        answerKey: q.answerKey || {},
      })
    )
    .digest('hex')
    .slice(0, 16);
}
