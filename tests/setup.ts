// Every test file gets its own in-memory database unless it overrides this before importing the db module.
process.env.DATABASE_PATH = ':memory:';
process.env.TRUST_PROXY = 'false';
delete process.env.ALLOWED_ORIGINS;
