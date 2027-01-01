import { deterministicUuid } from './helpers.js';

export const RAW_PROFESSIONAL_DOMAINS = [
  {
    slug: 'software-development',
    name: 'Software Development',
    description: 'Full-stack, frontend, backend, mobile, and systems software engineering.',
    displayOrder: 1,
  },
  {
    slug: 'data-analytics',
    name: 'Data Analytics',
    description: 'Business intelligence, SQL querying, spreadsheet modeling, and visual reporting.',
    displayOrder: 2,
  },
  {
    slug: 'data-science',
    name: 'Data Science',
    description: 'Statistical inference, experimentation, predictive modeling, and data pipelines.',
    displayOrder: 3,
  },
  {
    slug: 'ai-machine-learning',
    name: 'Artificial Intelligence and Machine Learning',
    description: 'Deep learning, NLP, computer vision, LLM systems, and MLOps.',
    displayOrder: 4,
  },
  {
    slug: 'cybersecurity',
    name: 'Cybersecurity',
    description: 'Application security, SOC operations, threat detection, and IAM hardening.',
    displayOrder: 5,
  },
  {
    slug: 'cloud-computing',
    name: 'Cloud Computing',
    description: 'Cloud architecture, containers, Kubernetes, IaC, and DevOps automation.',
    displayOrder: 6,
  },
  {
    slug: 'networking',
    name: 'Networking',
    description: 'TCP/IP, routing and switching, DNS, firewalls, VPNs, and network reliability.',
    displayOrder: 7,
  },
  {
    slug: 'ui-ux-design',
    name: 'UI/UX Design',
    description: 'User research, wireframing, prototyping, accessibility, and design systems.',
    displayOrder: 8,
  },
  {
    slug: 'digital-marketing',
    name: 'Digital Marketing',
    description: 'SEO, paid acquisition, content strategy, social media, and web analytics.',
    displayOrder: 9,
  },
  {
    slug: 'finance-accounting',
    name: 'Finance and Accounting',
    description: 'Financial modeling, accounting principles, budgeting, auditing, and compliance.',
    displayOrder: 10,
  },
  {
    slug: 'human-resources',
    name: 'Human Resources',
    description: 'Talent acquisition, employee relations, HR analytics, and performance management.',
    displayOrder: 11,
  },
  {
    slug: 'business-management',
    name: 'Business Management',
    description: 'Project management, Agile delivery, strategic planning, and business analysis.',
    displayOrder: 12,
  },
  {
    slug: 'healthcare',
    name: 'Healthcare',
    description: 'Clinical documentation, HIPAA compliance, health informatics, and patient care.',
    displayOrder: 13,
  },
  {
    slug: 'engineering',
    name: 'Engineering',
    description: 'CAD design, systems engineering, quality assurance, and manufacturing processes.',
    displayOrder: 14,
  },
  {
    slug: 'education',
    name: 'Education',
    description: 'Curriculum design, instructional design, assessment, and learning technology.',
    displayOrder: 15,
  },
  {
    slug: 'sales-marketing',
    name: 'Sales and Marketing',
    description: 'B2B sales, CRM pipelines, account management, negotiation, and go-to-market.',
    displayOrder: 16,
  },
];

export const PROFESSIONAL_DOMAINS = RAW_PROFESSIONAL_DOMAINS.map((d) => ({
  id: deterministicUuid(`domain:${d.slug}`),
  ...d,
  isActive: true,
}));

export const EXTRA_RAW_CATEGORIES = [
  {
    slug: 'data-analytics-bi',
    name: 'Data Analytics & BI',
    kind: 'technical',
    description: 'Spreadsheets, BI dashboards, statistical analysis, data cleaning, and storytelling.',
    displayOrder: 8,
  },
  {
    slug: 'networking-infrastructure',
    name: 'Networking & Infrastructure',
    kind: 'technical',
    description: 'Network protocols, routing, switching, firewalls, and infrastructure monitoring.',
    displayOrder: 9,
  },
  {
    slug: 'ui-ux-product-design',
    name: 'UI/UX & Product Design',
    kind: 'technical',
    description: 'Design tools, wireframing, user research, usability testing, and design systems.',
    displayOrder: 10,
  },
  {
    slug: 'digital-marketing-growth',
    name: 'Digital Marketing & Growth',
    kind: 'technical',
    description: 'Search engine optimization, paid media, analytics, content, and email campaigns.',
    displayOrder: 11,
  },
  {
    slug: 'finance-accounting',
    name: 'Finance & Accounting',
    kind: 'technical',
    description: 'Financial modeling, GAAP/IFRS accounting, budgeting, auditing, and tax.',
    displayOrder: 12,
  },
  {
    slug: 'human-resources-people',
    name: 'Human Resources & People Ops',
    kind: 'technical',
    description: 'Recruiting, HRIS, people analytics, compensation, and compliance.',
    displayOrder: 13,
  },
  {
    slug: 'business-operations',
    name: 'Business & Project Management',
    kind: 'technical',
    description: 'Project delivery, Agile/Scrum, business analysis, and operations.',
    displayOrder: 14,
  },
  {
    slug: 'healthcare-clinical',
    name: 'Healthcare & Clinical Ops',
    kind: 'technical',
    description: 'Clinical workflows, HIPAA compliance, EHR/health informatics, and patient care.',
    displayOrder: 15,
  },
  {
    slug: 'engineering-manufacturing',
    name: 'Engineering & Quality',
    kind: 'technical',
    description: 'CAD, Six Sigma, systems engineering, and manufacturing operations.',
    displayOrder: 16,
  },
  {
    slug: 'education-training',
    name: 'Education & Instructional Design',
    kind: 'technical',
    description: 'Curriculum development, LMS platforms, pedagogy, and learner assessment.',
    displayOrder: 17,
  },
  {
    slug: 'sales-revenue',
    name: 'Sales & Revenue Operations',
    kind: 'technical',
    description: 'B2B prospecting, CRM management, pipeline forecasting, and account growth.',
    displayOrder: 18,
  },
];

// Primary domain mapping for the original 19 skills
export const EXISTING_SKILL_DOMAIN_MAP = {
  python: 'software-development',
  java: 'software-development',
  c: 'software-development',
  cpp: 'software-development',
  javascript: 'software-development',
  typescript: 'software-development',
  react: 'software-development',
  nodejs: 'software-development',
  sql: 'data-analytics',
  'system-design': 'software-development',
  'ai-ml': 'ai-machine-learning',
  'data-science': 'data-science',
  cloud: 'cloud-computing',
  'git-devops': 'cloud-computing',
  cybersecurity: 'cybersecurity',
  'ui-ux': 'ui-ux-design',
  communication: 'business-management',
  'problem-solving': 'software-development',
  'leadership-collaboration': 'business-management',
};

export const EXTRA_RAW_SKILLS = [
  // ---- Data Analytics & BI ----
  {
    slug: 'excel',
    name: 'Excel',
    categorySlug: 'data-analytics-bi',
    domainSlug: 'data-analytics',
    skillKind: 'technical',
    description: 'Pivot tables, XLOOKUP/INDEX-MATCH, Power Query, conditional logic, and spreadsheet modeling.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 20,
    topics: [
      { slug: 'excel-formulas-lookup', name: 'Formulas & Lookup Functions', description: 'XLOOKUP, INDEX/MATCH, SUMIFS, and nested logic' },
      { slug: 'excel-pivots-powerquery', name: 'Pivot Tables & Power Query', description: 'Data aggregation, grouping, and repeatable transforms' },
      { slug: 'excel-modeling-audit', name: 'Data Validation & Modeling', description: 'Error handling, dynamic ranges, and auditability' },
    ],
  },
  {
    slug: 'statistics',
    name: 'Statistics',
    categorySlug: 'data-analytics-bi',
    domainSlug: 'data-analytics',
    skillKind: 'technical',
    description: 'Descriptive statistics, probability distributions, confidence intervals, and hypothesis testing.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 21,
    topics: [
      { slug: 'stats-descriptive', name: 'Central Tendency & Dispersion', description: 'Mean, median, variance, standard deviation, and outliers' },
      { slug: 'stats-inference', name: 'Hypothesis Testing & p-values', description: 't-tests, chi-square, confidence intervals, and Type I/II errors' },
      { slug: 'stats-correlation', name: 'Correlation & Regression', description: 'Pearson/Spearman correlation, linear regression, and confounding' },
    ],
  },
  {
    slug: 'power-bi',
    name: 'Power BI',
    categorySlug: 'data-analytics-bi',
    domainSlug: 'data-analytics',
    skillKind: 'technical',
    description: 'DAX measures, star-schema data modeling, Power Query ETL, and interactive executive dashboards.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 22,
    topics: [
      { slug: 'pbi-modeling-dax', name: 'Data Modeling & DAX', description: 'Star schema, CALCULATE, filter context, and measures vs columns' },
      { slug: 'pbi-powerquery', name: 'Power Query & ETL', description: 'Query folding, merging, appending, and data types' },
      { slug: 'pbi-visuals-rls', name: 'Dashboards & Row-Level Security', description: 'Drill-through, KPI cards, and RLS governance' },
    ],
  },
  {
    slug: 'tableau',
    name: 'Tableau',
    categorySlug: 'data-analytics-bi',
    domainSlug: 'data-analytics',
    skillKind: 'technical',
    description: 'Calculated fields, LOD expressions, table calculations, and interactive storyboards.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 23,
    topics: [
      { slug: 'tab-dimensions-measures', name: 'Dimensions, Measures & Shelves', description: 'Discrete vs continuous, aggregations, and marks' },
      { slug: 'tab-lod-calcs', name: 'LOD & Table Calculations', description: 'FIXED/INCLUDE/EXCLUDE and running totals' },
      { slug: 'tab-dashboards', name: 'Interactive Dashboards & Filters', description: 'Filter actions, parameters, and performance optimization' },
    ],
  },
  {
    slug: 'data-cleaning',
    name: 'Data Cleaning',
    categorySlug: 'data-analytics-bi',
    domainSlug: 'data-analytics',
    skillKind: 'technical',
    description: 'Handling missing values, deduplication, schema standardization, outlier detection, and validation.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 24,
    topics: [
      { slug: 'dc-missing-duplicates', name: 'Missing Data & Deduplication', description: 'Imputation strategies, null semantics, and composite key dedup' },
      { slug: 'dc-standardization', name: 'Type Normalization & Parsing', description: 'Date/timezone parsing, encoding, and string normalization' },
      { slug: 'dc-quality-checks', name: 'Outliers & Data Quality Rules', description: 'Anomaly detection, referential integrity, and assertions' },
    ],
  },
  {
    slug: 'data-visualization',
    name: 'Data Visualization',
    categorySlug: 'data-analytics-bi',
    domainSlug: 'data-analytics',
    skillKind: 'technical',
    description: 'Chart selection, visual encoding, color accessibility, and executive data storytelling.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 25,
    topics: [
      { slug: 'dv-chart-selection', name: 'Chart Selection & Encoding', description: 'Choosing bar, line, scatter, heatmap, or distribution plots' },
      { slug: 'dv-integrity', name: 'Visual Integrity & Accessibility', description: 'Zero baselines, avoiding chartjunk, and colorblind-safe palettes' },
      { slug: 'dv-storytelling', name: 'Executive Storytelling', description: 'Annotations, hierarchy, and action-oriented KPI design' },
    ],
  },
  {
    slug: 'r-programming',
    name: 'R Programming',
    categorySlug: 'ai-data-science',
    domainSlug: 'data-science',
    skillKind: 'technical',
    description: 'Statistical computing, tidyverse data manipulation, ggplot2 visualization, and modeling.',
    displayOrder: 26,
    topics: [
      { slug: 'r-tidyverse', name: 'Data Wrangling with Tidyverse', description: 'dplyr pipelines, tidyr, and data frames' },
      { slug: 'r-stats-viz', name: 'Statistical Modeling & ggplot2', description: 'Linear models, hypothesis tests, and grammar of graphics' },
    ],
  },
  {
    slug: 'apache-spark',
    name: 'Apache Spark',
    categorySlug: 'ai-data-science',
    domainSlug: 'data-science',
    skillKind: 'technical',
    description: 'Distributed data processing, Spark SQL, partitioning, and PySpark transformations.',
    displayOrder: 27,
    topics: [
      { slug: 'spark-core', name: 'DataFrames, Transformations & Actions', description: 'Lazy evaluation, DAGs, and catalyst optimizer' },
      { slug: 'spark-perf', name: 'Partitioning & Shuffle Tuning', description: 'Broadcast joins, skew mitigation, and caching' },
    ],
  },
  // ---- AI & ML ----
  {
    slug: 'deep-learning',
    name: 'Deep Learning',
    categorySlug: 'ai-data-science',
    domainSlug: 'ai-machine-learning',
    skillKind: 'technical',
    description: 'Neural networks, backpropagation, CNNs, Transformers, and training stability.',
    displayOrder: 28,
    topics: [
      { slug: 'dl-architectures', name: 'Neural Architectures', description: 'MLPs, CNNs, RNNs, and Transformer attention' },
      { slug: 'dl-training', name: 'Optimization & Regularization', description: 'Adam, batch/layer norm, dropout, and vanishing gradients' },
    ],
  },
  {
    slug: 'nlp-llms',
    name: 'NLP & LLMs',
    categorySlug: 'ai-data-science',
    domainSlug: 'ai-machine-learning',
    skillKind: 'technical',
    description: 'Tokenization, embeddings, RAG architectures, prompt engineering, and evaluation.',
    displayOrder: 29,
    topics: [
      { slug: 'nlp-embeddings', name: 'Text Processing & Embeddings', description: 'Tokenizers, semantic search, and vector indexing' },
      { slug: 'nlp-rag-eval', name: 'RAG & LLM Evaluation', description: 'Grounding, chunking strategies, and hallucination metrics' },
    ],
  },
  {
    slug: 'mlops',
    name: 'MLOps',
    categorySlug: 'ai-data-science',
    domainSlug: 'ai-machine-learning',
    skillKind: 'technical',
    description: 'Model registries, feature stores, CI/CD for ML, and production drift monitoring.',
    displayOrder: 30,
    topics: [
      { slug: 'mlops-pipelines', name: 'Training & Deployment Pipelines', description: 'Reproducibility, experiment tracking, and model serving' },
      { slug: 'mlops-monitoring', name: 'Drift & Reliability', description: 'Data drift, concept drift, and shadow deployments' },
    ],
  },
  // ---- Cloud & Networking ----
  {
    slug: 'kubernetes',
    name: 'Kubernetes',
    categorySlug: 'cloud-devops',
    domainSlug: 'cloud-computing',
    skillKind: 'technical',
    description: 'Pods, deployments, services, ingress, RBAC, and cluster troubleshooting.',
    displayOrder: 31,
    topics: [
      { slug: 'k8s-workloads', name: 'Pods, Deployments & Services', description: 'ReplicaSets, rolling updates, readiness/liveness probes' },
      { slug: 'k8s-security', name: 'Config, Secrets & RBAC', description: 'Namespaces, network policies, and resource limits' },
    ],
  },
  {
    slug: 'terraform',
    name: 'Terraform (IaC)',
    categorySlug: 'cloud-devops',
    domainSlug: 'cloud-computing',
    skillKind: 'technical',
    description: 'Declarative infrastructure, state management, modules, and drift detection.',
    displayOrder: 32,
    topics: [
      { slug: 'tf-state', name: 'State, Modules & Workspaces', description: 'Remote state locking, reusable modules, and plan/apply' },
    ],
  },
  {
    slug: 'tcp-ip',
    name: 'TCP/IP & Network Protocols',
    categorySlug: 'networking-infrastructure',
    domainSlug: 'networking',
    skillKind: 'technical',
    description: 'OSI model, IPv4/IPv6 subnetting, TCP handshakes, DNS, DHCP, and HTTP/TLS.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 33,
    topics: [
      { slug: 'net-osi-subnetting', name: 'OSI Model & Subnetting', description: 'CIDR, IP addressing, ARP, and packet encapsulation' },
      { slug: 'net-tcp-dns', name: 'TCP/UDP, DNS & DHCP', description: 'Three-way handshake, ports, DNS resolution, and leases' },
    ],
  },
  {
    slug: 'routing-switching',
    name: 'Routing & Switching',
    categorySlug: 'networking-infrastructure',
    domainSlug: 'networking',
    skillKind: 'technical',
    description: 'VLANs, trunking, STP, OSPF, BGP fundamentals, and Layer 2/3 troubleshooting.',
    displayOrder: 34,
    topics: [
      { slug: 'rs-layer2', name: 'VLANs & Switching', description: '802.1Q trunking, MAC tables, and spanning tree' },
      { slug: 'rs-layer3', name: 'Static & Dynamic Routing', description: 'OSPF, BGP peering, and route tables' },
    ],
  },
  {
    slug: 'network-security',
    name: 'Network Security & Firewalls',
    categorySlug: 'networking-infrastructure',
    domainSlug: 'networking',
    skillKind: 'technical',
    description: 'Stateful firewalls, VPNs, IDS/IPS, zero-trust segmentation, and packet analysis.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 35,
    topics: [
      { slug: 'nsec-firewalls-vpn', name: 'Firewalls, ACLs & VPNs', description: 'Ingress/egress rules, IPsec/WireGuard, and DMZ design' },
      { slug: 'nsec-monitoring', name: 'IDS/IPS & Traffic Analysis', description: 'Packet capture, anomaly detection, and micro-segmentation' },
    ],
  },
  // ---- Cybersecurity ----
  {
    slug: 'penetration-testing',
    name: 'Penetration Testing',
    categorySlug: 'cybersecurity-design',
    domainSlug: 'cybersecurity',
    skillKind: 'technical',
    description: 'Reconnaissance, vulnerability assessment, exploitation ethics, and remediation reporting.',
    displayOrder: 36,
    topics: [
      { slug: 'pentest-recon', name: 'Enumeration & Vulnerability Scanning', description: 'Attack surface mapping and CVSS prioritization' },
      { slug: 'pentest-reporting', name: 'Exploitation & Remediation', description: 'Proof-of-concept validation and risk communication' },
    ],
  },
  {
    slug: 'siem-soc',
    name: 'SIEM & SOC Operations',
    categorySlug: 'cybersecurity-design',
    domainSlug: 'cybersecurity',
    skillKind: 'technical',
    description: 'Log correlation, alert triage, incident containment, and MITRE ATT&CK mapping.',
    displayOrder: 37,
    topics: [
      { slug: 'soc-triage', name: 'Alert Triage & Log Analysis', description: 'False positive filtering, correlation rules, and IOCs' },
      { slug: 'soc-ir', name: 'Incident Response & Containment', description: 'Playbooks, forensics preservation, and post-incident review' },
    ],
  },
  // ---- UI/UX Design ----
  {
    slug: 'figma',
    name: 'Figma',
    categorySlug: 'ui-ux-product-design',
    domainSlug: 'ui-ux-design',
    skillKind: 'technical',
    description: 'Auto-layout, component variants, design tokens, interactive prototyping, and dev handoff.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 38,
    topics: [
      { slug: 'figma-components', name: 'Components, Variants & Auto-Layout', description: 'Responsive constraints, nested components, and tokens' },
      { slug: 'figma-handoff', name: 'Prototyping & Developer Handoff', description: 'Interactive flows, specs, and design system hygiene' },
    ],
  },
  {
    slug: 'user-research',
    name: 'User Research & Usability Testing',
    categorySlug: 'ui-ux-product-design',
    domainSlug: 'ui-ux-design',
    skillKind: 'technical',
    description: 'User interviews, usability test moderation, synthesis, personas, and journey mapping.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 39,
    topics: [
      { slug: 'uxr-methods', name: 'Qualitative & Quantitative Methods', description: 'Moderated tests, surveys, and bias-free questioning' },
      { slug: 'uxr-synthesis', name: 'Synthesis & Actionable Insights', description: 'Affinity mapping, severity ratings, and journey maps' },
    ],
  },
  {
    slug: 'wireframing-prototyping',
    name: 'Wireframing & Prototyping',
    categorySlug: 'ui-ux-product-design',
    domainSlug: 'ui-ux-design',
    skillKind: 'technical',
    description: 'Low-to-high fidelity flows, information architecture, and rapid iteration.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 40,
    topics: [
      { slug: 'wp-ia', name: 'Information Architecture & Flows', description: 'Task flows, navigation hierarchy, and edge-case states' },
      { slug: 'wp-validation', name: 'Interactive Prototyping', description: 'Micro-interactions and early concept validation' },
    ],
  },
  // ---- Digital Marketing ----
  {
    slug: 'seo',
    name: 'SEO (Search Engine Optimization)',
    categorySlug: 'digital-marketing-growth',
    domainSlug: 'digital-marketing',
    skillKind: 'technical',
    description: 'Technical SEO, keyword intent, on-page optimization, Core Web Vitals, and link strategy.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 41,
    topics: [
      { slug: 'seo-technical', name: 'Technical SEO & Crawling', description: 'Sitemaps, canonicals, robots.txt, and structured data' },
      { slug: 'seo-onpage', name: 'Keyword Intent & On-Page', description: 'Search intent, internal linking, and content hierarchy' },
    ],
  },
  {
    slug: 'google-analytics',
    name: 'Google Analytics & Attribution',
    categorySlug: 'digital-marketing-growth',
    domainSlug: 'digital-marketing',
    skillKind: 'technical',
    description: 'GA4 event tracking, conversion funnels, UTM governance, and channel attribution.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 42,
    topics: [
      { slug: 'ga-events', name: 'Events, Conversions & UTMs', description: 'GA4 event model, funnel drop-off, and campaign tagging' },
      { slug: 'ga-attribution', name: 'Attribution & Cohort Analysis', description: 'ROAS, CAC, LTV, and multi-touch attribution' },
    ],
  },
  {
    slug: 'social-media-marketing',
    name: 'Social Media Marketing',
    categorySlug: 'digital-marketing-growth',
    domainSlug: 'digital-marketing',
    skillKind: 'technical',
    description: 'Channel strategy, audience growth, paid social targeting, and engagement metrics.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 43,
    topics: [
      { slug: 'smm-strategy', name: 'Platform Strategy & Content', description: 'Format fit, community building, and publishing cadence' },
      { slug: 'smm-metrics', name: 'Paid Social & Performance', description: 'CTR, CPM, CPA, and creative A/B testing' },
    ],
  },
  {
    slug: 'content-marketing',
    name: 'Content Marketing',
    categorySlug: 'digital-marketing-growth',
    domainSlug: 'digital-marketing',
    skillKind: 'technical',
    description: 'Editorial strategy, funnel-aligned copywriting, distribution, and content ROI.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 44,
    topics: [
      { slug: 'cm-funnel', name: 'Funnel & Editorial Strategy', description: 'TOFU/MOFU/BOFU mapping and audience pain points' },
      { slug: 'cm-distribution', name: 'Distribution & Conversion', description: 'Repurposing, CTAs, and measuring content-assisted pipeline' },
    ],
  },
  {
    slug: 'sem-paid-ads',
    name: 'SEM & Paid Advertising',
    categorySlug: 'digital-marketing-growth',
    domainSlug: 'digital-marketing',
    skillKind: 'technical',
    description: 'Google Ads bidding, keyword match types, Quality Score, and landing page conversion.',
    displayOrder: 45,
    topics: [
      { slug: 'sem-campaigns', name: 'Campaign Structure & Bidding', description: 'Match types, negative keywords, and ROAS bidding' },
    ],
  },
  {
    slug: 'email-marketing',
    name: 'Email Marketing & Automation',
    categorySlug: 'digital-marketing-growth',
    domainSlug: 'digital-marketing',
    skillKind: 'technical',
    description: 'Lifecycle drip sequences, segmentation, deliverability, and open/click optimization.',
    displayOrder: 46,
    topics: [
      { slug: 'em-lifecycle', name: 'Segmentation & Deliverability', description: 'SPF/DKIM/DMARC, list hygiene, and A/B testing' },
    ],
  },
  // ---- Finance & Accounting ----
  {
    slug: 'financial-modeling',
    name: 'Financial Modeling',
    categorySlug: 'finance-accounting',
    domainSlug: 'finance-accounting',
    skillKind: 'technical',
    description: 'Three-statement modeling, DCF valuation, sensitivity analysis, and scenario forecasting.',
    displayOrder: 47,
    topics: [
      { slug: 'fm-statements', name: 'Three-Statement & DCF Modeling', description: 'Income statement, balance sheet, cash flow linkage' },
    ],
  },
  {
    slug: 'accounting-principles',
    name: 'Accounting Principles (GAAP/IFRS)',
    categorySlug: 'finance-accounting',
    domainSlug: 'finance-accounting',
    skillKind: 'technical',
    description: 'Accrual accounting, revenue recognition, general ledger reconciliation, and financial statements.',
    displayOrder: 48,
    topics: [
      { slug: 'acc-gaap', name: 'Accruals, Reconciliation & Reporting', description: 'Debits/credits, journal entries, and close checklists' },
    ],
  },
  {
    slug: 'budgeting-forecasting',
    name: 'Budgeting & Forecasting',
    categorySlug: 'finance-accounting',
    domainSlug: 'finance-accounting',
    skillKind: 'technical',
    description: 'Variance analysis, rolling forecasts, cost-center planning, and KPI tracking.',
    displayOrder: 49,
    topics: [
      { slug: 'bf-variance', name: 'Variance Analysis & Rolling Forecasts', description: 'Budget vs actuals, driver-based planning' },
    ],
  },
  // ---- Human Resources ----
  {
    slug: 'talent-acquisition',
    name: 'Talent Acquisition & Sourcing',
    categorySlug: 'human-resources-people',
    domainSlug: 'human-resources',
    skillKind: 'technical',
    description: 'Structured interviewing, candidate sourcing, ATS pipelines, and offer calibration.',
    displayOrder: 50,
    topics: [
      { slug: 'ta-sourcing', name: 'Sourcing & Structured Interviews', description: 'Rubrics, bias reduction, and pipeline conversion' },
    ],
  },
  {
    slug: 'hr-analytics',
    name: 'HR Analytics & HRIS',
    categorySlug: 'human-resources-people',
    domainSlug: 'human-resources',
    skillKind: 'technical',
    description: 'Attrition analysis, workforce planning, compensation benchmarking, and HRIS workflows.',
    displayOrder: 51,
    topics: [
      { slug: 'hra-metrics', name: 'People Metrics & Retention', description: 'Turnover, time-to-fill, eNPS, and headcount planning' },
    ],
  },
  {
    slug: 'employee-relations',
    name: 'Employee Relations & Compliance',
    categorySlug: 'human-resources-people',
    domainSlug: 'human-resources',
    skillKind: 'technical',
    description: 'Labor compliance, policy administration, performance improvement, and workplace mediation.',
    displayOrder: 52,
    topics: [
      { slug: 'er-policy', name: 'Policy & Workplace Compliance', description: 'Investigations, documentation, and fair process' },
    ],
  },
  // ---- Business Management ----
  {
    slug: 'project-management',
    name: 'Project Management',
    categorySlug: 'business-operations',
    domainSlug: 'business-management',
    skillKind: 'technical',
    description: 'Scope, schedule, risk management, RACI ownership, and milestone delivery.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 53,
    topics: [
      { slug: 'pm-planning-risk', name: 'Scope, Schedule & Risk Management', description: 'Critical path, risk registers, and change control' },
      { slug: 'pm-execution', name: 'Stakeholder Alignment & Delivery', description: 'RACI matrices, status reporting, and dependency tracking' },
    ],
  },
  {
    slug: 'agile-scrum',
    name: 'Agile & Scrum',
    categorySlug: 'business-operations',
    domainSlug: 'business-management',
    skillKind: 'technical',
    description: 'Sprint planning, backlog refinement, velocity, Kanban flow, and retrospectives.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 54,
    topics: [
      { slug: 'ag-scrum-events', name: 'Scrum Events & Artifacts', description: 'Sprint goals, Definition of Done, and backlog prioritization' },
      { slug: 'ag-kanban', name: 'Flow Metrics & Continuous Improvement', description: 'WIP limits, cycle time, and actionable retrospectives' },
    ],
  },
  {
    slug: 'business-analysis',
    name: 'Business Analysis',
    categorySlug: 'business-operations',
    domainSlug: 'business-management',
    skillKind: 'technical',
    description: 'Requirements elicitation, BPMN process mapping, gap analysis, and acceptance criteria.',
    displayOrder: 55,
    topics: [
      { slug: 'ba-requirements', name: 'Requirements & Process Modeling', description: 'User stories, BRDs, and current-to-future state mapping' },
    ],
  },
  // ---- Healthcare ----
  {
    slug: 'healthcare-compliance',
    name: 'Healthcare Compliance & HIPAA',
    categorySlug: 'healthcare-clinical',
    domainSlug: 'healthcare',
    skillKind: 'technical',
    description: 'PHI privacy, HIPAA safeguards, clinical audit readiness, and regulatory standards.',
    displayOrder: 56,
    topics: [
      { slug: 'hc-hipaa', name: 'HIPAA Privacy & Security Rules', description: 'Minimum necessary standard, breach notification, and access logs' },
    ],
  },
  {
    slug: 'health-informatics',
    name: 'Health Informatics & EHR',
    categorySlug: 'healthcare-clinical',
    domainSlug: 'healthcare',
    skillKind: 'technical',
    description: 'EHR workflows, HL7/FHIR interoperability, ICD-10 coding, and clinical data quality.',
    displayOrder: 57,
    topics: [
      { slug: 'hi-ehr', name: 'EHR Systems & Interoperability', description: 'Clinical data standards, patient safety, and reporting' },
    ],
  },
  // ---- Engineering ----
  {
    slug: 'cad-design',
    name: 'CAD & Engineering Design',
    categorySlug: 'engineering-manufacturing',
    domainSlug: 'engineering',
    skillKind: 'technical',
    description: '2D/3D parametric modeling, GD&T tolerances, assemblies, and engineering drawings.',
    displayOrder: 58,
    topics: [
      { slug: 'cad-modeling', name: 'Parametric Modeling & GD&T', description: 'Constraints, tolerances, and manufacturability' },
    ],
  },
  {
    slug: 'quality-assurance-six-sigma',
    name: 'Quality Assurance & Six Sigma',
    categorySlug: 'engineering-manufacturing',
    domainSlug: 'engineering',
    skillKind: 'technical',
    description: 'DMAIC methodology, statistical process control, root-cause FMEA, and defect reduction.',
    displayOrder: 59,
    topics: [
      { slug: 'qa-dmaic', name: 'DMAIC & Statistical Process Control', description: 'Control charts, capability indices, and FMEA' },
    ],
  },
  // ---- Education ----
  {
    slug: 'instructional-design',
    name: 'Instructional Design & Curriculum',
    categorySlug: 'education-training',
    domainSlug: 'education',
    skillKind: 'technical',
    description: 'ADDIE/Backward Design, learning objectives, rubric design, and LMS course authoring.',
    displayOrder: 60,
    topics: [
      { slug: 'id-design', name: 'Curriculum & Assessment Design', description: 'Bloom taxonomy, formative/summative rubrics, and accessibility' },
    ],
  },
  // ---- Sales & Marketing ----
  {
    slug: 'b2b-sales',
    name: 'B2B Sales & Pipeline Management',
    categorySlug: 'sales-revenue',
    domainSlug: 'sales-marketing',
    skillKind: 'technical',
    description: 'Discovery calls, MEDDIC/SPIN qualification, objection handling, and deal closing.',
    displayOrder: 61,
    topics: [
      { slug: 'sales-discovery', name: 'Discovery, Qualification & Closing', description: 'Value selling, multi-threading, and forecast accuracy' },
    ],
  },
  {
    slug: 'crm-salesforce',
    name: 'CRM & Sales Operations',
    categorySlug: 'sales-revenue',
    domainSlug: 'sales-marketing',
    skillKind: 'technical',
    description: 'CRM hygiene, funnel stage reporting, lead routing, and revenue dashboards.',
    displayOrder: 62,
    topics: [
      { slug: 'crm-ops', name: 'Pipeline Hygiene & Revenue Reporting', description: 'Conversion rates, SLA tracking, and territory planning' },
    ],
  },

  // ==================== NON-TECHNICAL / PROFESSIONAL CORE SKILLS ====================
  {
    slug: 'critical-thinking',
    name: 'Critical Thinking',
    categorySlug: 'professional-core',
    domainSlug: 'data-analytics',
    skillKind: 'non_technical',
    description: 'Evaluating evidence objectively, spotting logical fallacies, and questioning assumptions.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 63,
    topics: [
      { slug: 'ct-evidence', name: 'Evidence Evaluation & Bias Detection', description: 'Separating correlation from causation and spotting selection bias' },
      { slug: 'ct-reasoning', name: 'Structured Reasoning & Synthesis', description: 'Testing hypotheses and challenging hidden assumptions' },
    ],
  },
  {
    slug: 'analytical-thinking',
    name: 'Analytical Thinking',
    categorySlug: 'professional-core',
    domainSlug: 'data-analytics',
    skillKind: 'non_technical',
    description: 'Breaking down ambiguous business problems into measurable drivers, metrics, and hypotheses.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 64,
    topics: [
      { slug: 'at-drivers', name: 'Metric Trees & Driver Analysis', description: 'Decomposing KPI changes into actionable components' },
      { slug: 'at-patterns', name: 'Pattern Recognition & Validation', description: 'Sanity checks, base rates, and sensitivity reasoning' },
    ],
  },
  {
    slug: 'presentation-skills',
    name: 'Presentation Skills',
    categorySlug: 'professional-core',
    domainSlug: 'business-management',
    skillKind: 'non_technical',
    description: 'Structuring executive narratives, visual slide clarity, and tailoring insights to audiences.',
    supportedQuestionTypes: ['mcq', 'multi_select', 'conceptual', 'scenario'],
    defaultTimeLimitSeconds: 720,
    defaultQuestionCount: 6,
    passingScorePercent: 50,
    displayOrder: 65,
    topics: [
      { slug: 'pres-narrative', name: 'Narrative Structure & Pyramid Principle', description: 'Leading with key takeaways and supporting evidence' },
      { slug: 'pres-delivery', name: 'Audience Adaptation & Q&A Handling', description: 'Translating technical detail for executives and handling pushback' },
    ],
  },
  {
    slug: 'stakeholder-management',
    name: 'Stakeholder Management',
    categorySlug: 'professional-core',
    domainSlug: 'business-management',
    skillKind: 'non_technical',
    description: 'Aligning competing priorities, managing expectations, and building cross-functional trust.',
    displayOrder: 66,
    topics: [
      { slug: 'sm-alignment', name: 'Alignment & Expectation Setting', description: 'RACI clarity, trade-off communication, and escalation' },
    ],
  },
  {
    slug: 'time-management',
    name: 'Time Management & Prioritization',
    categorySlug: 'professional-core',
    domainSlug: 'business-management',
    skillKind: 'non_technical',
    description: 'Prioritizing high-impact work, managing deadlines, and avoiding context-switching overhead.',
    displayOrder: 67,
    topics: [
      { slug: 'tm-prioritization', name: 'Impact vs Urgency & Focus', description: 'Eisenhower matrix, timeboxing, and scope negotiation' },
    ],
  },
  {
    slug: 'negotiation',
    name: 'Negotiation & Persuasion',
    categorySlug: 'professional-core',
    domainSlug: 'sales-marketing',
    skillKind: 'non_technical',
    description: 'Principled negotiation, BATNA preparation, win-win framing, and handling objections.',
    displayOrder: 68,
    topics: [
      { slug: 'neg-principled', name: 'Win-Win Framing & Objection Handling', description: 'Interests vs positions and value-based agreements' },
    ],
  },
  {
    slug: 'attention-to-detail',
    name: 'Attention to Detail',
    categorySlug: 'professional-core',
    domainSlug: 'finance-accounting',
    skillKind: 'non_technical',
    description: 'Accuracy verification, edge-case auditing, and systematic quality checklists.',
    displayOrder: 69,
    topics: [
      { slug: 'atd-verification', name: 'Verification & Error Prevention', description: 'Cross-checking numbers, compliance rules, and edge cases' },
    ],
  },
  {
    slug: 'empathy-active-listening',
    name: 'Empathy & Active Listening',
    categorySlug: 'professional-core',
    domainSlug: 'human-resources',
    skillKind: 'non_technical',
    description: 'Understanding user, patient, or employee needs through structured listening and reflection.',
    displayOrder: 70,
    topics: [
      { slug: 'eal-listening', name: 'Reflective Listening & Needs Discovery', description: 'Validating perspectives and uncovering root concerns' },
    ],
  },
];

export const RAW_PROFESSIONAL_ROLES = [
  // Software Development
  { slug: 'software-developer', domainSlug: 'software-development', name: 'Software Developer', description: 'Builds reliable applications, APIs, and maintainable systems.', displayOrder: 1 },
  { slug: 'full-stack-developer', domainSlug: 'software-development', name: 'Full-Stack Developer', description: 'Builds end-to-end web applications across frontend, backend, and databases.', displayOrder: 2 },
  { slug: 'backend-engineer', domainSlug: 'software-development', name: 'Backend Engineer', description: 'Designs scalable APIs, databases, and distributed backend services.', displayOrder: 3 },
  { slug: 'frontend-engineer', domainSlug: 'software-development', name: 'Frontend Engineer', description: 'Crafts accessible, responsive, type-safe user interfaces.', displayOrder: 4 },

  // Data Analytics
  { slug: 'data-analyst', domainSlug: 'data-analytics', name: 'Data Analyst', description: 'Transforms raw data into actionable insights, dashboards, and business reports.', displayOrder: 5 },
  { slug: 'business-intelligence-analyst', domainSlug: 'data-analytics', name: 'Business Intelligence Analyst', description: 'Designs enterprise BI models, KPIs, and self-serve reporting.', displayOrder: 6 },

  // Data Science
  { slug: 'data-scientist', domainSlug: 'data-science', name: 'Data Scientist', description: 'Applies statistical modeling, experimentation, and ML to solve complex problems.', displayOrder: 7 },

  // AI & ML
  { slug: 'ml-engineer', domainSlug: 'ai-machine-learning', name: 'Machine Learning Engineer', description: 'Productionizes ML models, training pipelines, and scalable inference.', displayOrder: 8 },
  { slug: 'ai-engineer', domainSlug: 'ai-machine-learning', name: 'AI Engineer', description: 'Builds LLM, RAG, and applied generative AI applications.', displayOrder: 9 },

  // Cybersecurity
  { slug: 'cybersecurity-analyst', domainSlug: 'cybersecurity', name: 'Cybersecurity Analyst', description: 'Monitors threats, hardens systems, and responds to security incidents.', displayOrder: 10 },
  { slug: 'security-engineer', domainSlug: 'cybersecurity', name: 'Security Engineer', description: 'Designs secure architectures, AppSec controls, and automated defenses.', displayOrder: 11 },

  // Cloud Computing
  { slug: 'cloud-engineer', domainSlug: 'cloud-computing', name: 'Cloud / DevOps Engineer', description: 'Automates cloud infrastructure, CI/CD pipelines, and container platforms.', displayOrder: 12 },

  // Networking
  { slug: 'network-engineer', domainSlug: 'networking', name: 'Network Engineer', description: 'Designs, configures, and secures enterprise routing, switching, and VPNs.', displayOrder: 13 },

  // UI/UX Design
  { slug: 'ui-ux-designer', domainSlug: 'ui-ux-design', name: 'UI/UX Designer', description: 'Designs intuitive user flows, wireframes, prototypes, and accessible interfaces.', displayOrder: 14 },
  { slug: 'ux-researcher', domainSlug: 'ui-ux-design', name: 'UX Researcher', description: 'Conducts user research and usability testing to guide product decisions.', displayOrder: 15 },

  // Digital Marketing
  { slug: 'digital-marketing-specialist', domainSlug: 'digital-marketing', name: 'Digital Marketing Specialist', description: 'Drives growth across SEO, paid media, content, social, and analytics.', displayOrder: 16 },

  // Finance & Accounting
  { slug: 'financial-analyst', domainSlug: 'finance-accounting', name: 'Financial Analyst', description: 'Builds financial models, forecasts, and variance analyses.', displayOrder: 17 },
  { slug: 'accountant', domainSlug: 'finance-accounting', name: 'Accountant', description: 'Manages general ledger, GAAP/IFRS reporting, and financial controls.', displayOrder: 18 },

  // Human Resources
  { slug: 'hr-specialist', domainSlug: 'human-resources', name: 'HR & Talent Specialist', description: 'Leads talent acquisition, employee relations, and people analytics.', displayOrder: 19 },

  // Business Management
  { slug: 'project-manager', domainSlug: 'business-management', name: 'Project Manager', description: 'Delivers cross-functional initiatives on scope, schedule, and budget.', displayOrder: 20 },
  { slug: 'business-analyst', domainSlug: 'business-management', name: 'Business Analyst', description: 'Bridges business needs and technical solutions through requirements and data.', displayOrder: 21 },

  // Healthcare
  { slug: 'healthcare-operations-specialist', domainSlug: 'healthcare', name: 'Healthcare Operations & Informatics Specialist', description: 'Supports clinical workflows, HIPAA compliance, and EHR data quality.', displayOrder: 22 },

  // Engineering
  { slug: 'systems-quality-engineer', domainSlug: 'engineering', name: 'Engineering & Quality Specialist', description: 'Designs physical/engineered systems and drives Six Sigma quality.', displayOrder: 23 },

  // Education
  { slug: 'instructional-designer', domainSlug: 'education', name: 'Instructional Designer & Educator', description: 'Designs curricula, learning assessments, and digital learning experiences.', displayOrder: 24 },

  // Sales & Marketing
  { slug: 'sales-executive', domainSlug: 'sales-marketing', name: 'Sales & Account Executive', description: 'Drives B2B pipeline growth, consultative discovery, and account retention.', displayOrder: 25 },
];

export const PROFESSIONAL_ROLES = RAW_PROFESSIONAL_ROLES.map((r) => ({
  id: deterministicUuid(`role:${r.slug}`),
  domainId: deterministicUuid(`domain:${r.domainSlug}`),
  ...r,
  isActive: true,
}));

const RAW_ROLE_SKILL_MAPPINGS = {
  'software-developer': {
    technical: ['python', 'java', 'javascript', 'typescript', 'sql', 'git-devops', 'system-design'],
    non_technical: ['problem-solving', 'communication', 'critical-thinking', 'leadership-collaboration', 'time-management'],
  },
  'full-stack-developer': {
    technical: ['javascript', 'typescript', 'react', 'nodejs', 'sql', 'git-devops', 'system-design'],
    non_technical: ['problem-solving', 'communication', 'critical-thinking', 'leadership-collaboration'],
  },
  'backend-engineer': {
    technical: ['nodejs', 'python', 'java', 'sql', 'system-design', 'cloud', 'git-devops'],
    non_technical: ['problem-solving', 'analytical-thinking', 'communication', 'critical-thinking'],
  },
  'frontend-engineer': {
    technical: ['javascript', 'typescript', 'react', 'ui-ux', 'git-devops'],
    non_technical: ['communication', 'problem-solving', 'attention-to-detail', 'leadership-collaboration'],
  },
  'data-analyst': {
    technical: ['sql', 'excel', 'python', 'statistics', 'power-bi', 'tableau', 'data-cleaning', 'data-visualization'],
    non_technical: ['communication', 'critical-thinking', 'analytical-thinking', 'problem-solving', 'presentation-skills'],
  },
  'business-intelligence-analyst': {
    technical: ['sql', 'power-bi', 'tableau', 'excel', 'data-cleaning', 'data-visualization', 'statistics'],
    non_technical: ['analytical-thinking', 'presentation-skills', 'stakeholder-management', 'communication'],
  },
  'data-scientist': {
    technical: ['python', 'sql', 'statistics', 'data-science', 'ai-ml', 'r-programming', 'data-cleaning', 'data-visualization'],
    non_technical: ['analytical-thinking', 'critical-thinking', 'problem-solving', 'communication', 'presentation-skills'],
  },
  'ml-engineer': {
    technical: ['python', 'ai-ml', 'deep-learning', 'mlops', 'sql', 'cloud', 'git-devops'],
    non_technical: ['problem-solving', 'analytical-thinking', 'communication', 'critical-thinking'],
  },
  'ai-engineer': {
    technical: ['python', 'ai-ml', 'nlp-llms', 'deep-learning', 'nodejs', 'cloud'],
    non_technical: ['problem-solving', 'critical-thinking', 'communication', 'analytical-thinking'],
  },
  'cybersecurity-analyst': {
    technical: ['cybersecurity', 'network-security', 'siem-soc', 'tcp-ip', 'penetration-testing', 'cloud'],
    non_technical: ['critical-thinking', 'analytical-thinking', 'problem-solving', 'communication', 'attention-to-detail'],
  },
  'security-engineer': {
    technical: ['cybersecurity', 'network-security', 'penetration-testing', 'cloud', 'python', 'git-devops'],
    non_technical: ['problem-solving', 'critical-thinking', 'communication', 'stakeholder-management'],
  },
  'cloud-engineer': {
    technical: ['cloud', 'git-devops', 'kubernetes', 'terraform', 'python', 'network-security'],
    non_technical: ['problem-solving', 'communication', 'time-management', 'leadership-collaboration'],
  },
  'network-engineer': {
    technical: ['tcp-ip', 'routing-switching', 'network-security', 'cloud', 'cybersecurity'],
    non_technical: ['problem-solving', 'analytical-thinking', 'attention-to-detail', 'communication'],
  },
  'ui-ux-designer': {
    technical: ['ui-ux', 'figma', 'wireframing-prototyping', 'user-research'],
    non_technical: ['empathy-active-listening', 'communication', 'presentation-skills', 'critical-thinking', 'problem-solving'],
  },
  'ux-researcher': {
    technical: ['user-research', 'ui-ux', 'statistics', 'data-visualization', 'figma'],
    non_technical: ['empathy-active-listening', 'analytical-thinking', 'presentation-skills', 'communication'],
  },
  'digital-marketing-specialist': {
    technical: ['seo', 'google-analytics', 'social-media-marketing', 'content-marketing', 'sem-paid-ads', 'email-marketing'],
    non_technical: ['analytical-thinking', 'communication', 'presentation-skills', 'critical-thinking', 'time-management'],
  },
  'financial-analyst': {
    technical: ['excel', 'financial-modeling', 'budgeting-forecasting', 'accounting-principles', 'sql', 'power-bi'],
    non_technical: ['analytical-thinking', 'attention-to-detail', 'presentation-skills', 'critical-thinking', 'communication'],
  },
  'accountant': {
    technical: ['accounting-principles', 'excel', 'budgeting-forecasting', 'financial-modeling'],
    non_technical: ['attention-to-detail', 'analytical-thinking', 'time-management', 'communication'],
  },
  'hr-specialist': {
    technical: ['talent-acquisition', 'hr-analytics', 'employee-relations', 'excel'],
    non_technical: ['empathy-active-listening', 'communication', 'negotiation', 'stakeholder-management'],
  },
  'project-manager': {
    technical: ['project-management', 'agile-scrum', 'business-analysis', 'excel'],
    non_technical: ['leadership-collaboration', 'stakeholder-management', 'communication', 'time-management', 'problem-solving'],
  },
  'business-analyst': {
    technical: ['business-analysis', 'sql', 'excel', 'power-bi', 'agile-scrum', 'data-visualization'],
    non_technical: ['analytical-thinking', 'stakeholder-management', 'communication', 'critical-thinking', 'presentation-skills'],
  },
  'healthcare-operations-specialist': {
    technical: ['healthcare-compliance', 'health-informatics', 'excel', 'data-cleaning'],
    non_technical: ['attention-to-detail', 'empathy-active-listening', 'communication', 'problem-solving'],
  },
  'systems-quality-engineer': {
    technical: ['cad-design', 'quality-assurance-six-sigma', 'statistics', 'python'],
    non_technical: ['analytical-thinking', 'attention-to-detail', 'problem-solving', 'communication'],
  },
  'instructional-designer': {
    technical: ['instructional-design', 'ui-ux', 'content-marketing'],
    non_technical: ['communication', 'empathy-active-listening', 'presentation-skills', 'time-management'],
  },
  'sales-executive': {
    technical: ['b2b-sales', 'crm-salesforce', 'google-analytics', 'excel'],
    non_technical: ['negotiation', 'communication', 'presentation-skills', 'empathy-active-listening', 'time-management'],
  },
};

export const ROLE_SKILL_MAPPINGS = [];
for (const [roleSlug, groups] of Object.entries(RAW_ROLE_SKILL_MAPPINGS)) {
  const roleId = deterministicUuid(`role:${roleSlug}`);
  let order = 1;
  for (const kind of ['technical', 'non_technical']) {
    for (const skillSlug of groups[kind] || []) {
      ROLE_SKILL_MAPPINGS.push({
        id: deterministicUuid(`role_skill:${roleSlug}:${skillSlug}`),
        roleId,
        roleSlug,
        skillId: deterministicUuid(`skill:${skillSlug}`),
        skillSlug,
        skillKind: kind,
        priority: order <= 4 ? 'core' : 'recommended',
        recommendedDifficulty: 'comprehensive',
        displayOrder: order++,
        isActive: true,
      });
    }
  }
}
