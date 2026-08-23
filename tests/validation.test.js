import cron from 'node-cron';

// Validation functions extracted from routes for testability
export function validateProfile(input = {}) {
  const name = String(input.name || '').trim();
  const source = input.source || {};
  const target = input.target || {};

  if (!name || name.length > 255) return null;

  const sourceHost = String(source.host || '').trim();
  const sourcePort = Number(source.port);
  const sourceUsername = String(source.username || '').trim();
  const sourceDatabase = String(source.database || '').trim();
  const sourceSsl = input.source?.ssl ? 1 : 0;

  if (!sourceHost || !Number.isInteger(sourcePort) || sourcePort < 1 || sourcePort > 65535 ||
      !sourceUsername || !sourceDatabase) return null;

  const targetHost = String(target.host || '').trim();
  const targetPort = Number(target.port);
  const targetUsername = String(target.username || '').trim();
  const targetDatabase = String(target.database || '').trim();
  const targetSsl = input.target?.ssl ? 1 : 0;

  if (!targetHost || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535 ||
      !targetUsername || !targetDatabase) return null;

  return { name, sourceHost, sourcePort, sourceUsername, sourceDatabase, sourceSsl, targetHost, targetPort, targetUsername, targetDatabase, targetSsl };
}

export function validateSchedule(input = {}) {
  const name = String(input.name || '').trim();
  const profileId = Number(input.profileId);
  const cronExpression = String(input.cronExpression || '').trim();
  const retentionDays = Number(input.retentionDays);

  if (!name || name.length > 120) return null;
  if (!Number.isInteger(profileId) || profileId < 1) return null;
  if (!cron.validate(cronExpression)) return null;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) return null;

  return {
    name,
    profileId,
    cronExpression,
    retentionDays,
    enabled: input.enabled === false || input.enabled === 0 || input.enabled === '0' ? 0 : 1,
  };
}

describe('Validation - Profile Validation', () => {
  test('validateProfile requires all fields', () => {
    expect(validateProfile({})).toBeNull();
  });

  test('validateProfile requires profile name', () => {
    const valid = {
      name: 'Test Profile',
      source: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
      target: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
    };
    expect(validateProfile({ ...valid, name: '' })).toBeNull();
    expect(validateProfile({ ...valid, name: '   ' })).toBeNull();
  });

  test('validateProfile rejects profile name > 255 chars', () => {
    const valid = {
      name: 'x'.repeat(256),
      source: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
      target: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
    };
    expect(validateProfile(valid)).toBeNull();
  });

  test('validateProfile requires source host', () => {
    const valid = {
      name: 'Test',
      source: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
      target: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
    };
    expect(validateProfile({ ...valid, source: { ...valid.source, host: '' } })).toBeNull();
  });

  test('validateProfile validates source port range', () => {
    const valid = {
      name: 'Test',
      source: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
      target: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
    };
    expect(validateProfile({ ...valid, source: { ...valid.source, port: 0 } })).toBeNull();
    expect(validateProfile({ ...valid, source: { ...valid.source, port: 65536 } })).toBeNull();
    expect(validateProfile({ ...valid, source: { ...valid.source, port: 'not-a-port' } })).toBeNull();
  });

  test('validateProfile accepts valid source port', () => {
    const valid = {
      name: 'Test',
      source: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
      target: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
    };
    const result = validateProfile(valid);
    expect(result).not.toBeNull();
    expect(result.sourcePort).toBe(3306);
  });

  test('validateProfile requires source username and database', () => {
    const valid = {
      name: 'Test',
      source: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
      target: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
    };
    expect(validateProfile({ ...valid, source: { ...valid.source, username: '' } })).toBeNull();
    expect(validateProfile({ ...valid, source: { ...valid.source, database: '' } })).toBeNull();
  });

  test('validateProfile requires target host, port, username, database', () => {
    const valid = {
      name: 'Test',
      source: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
      target: { host: 'localhost', port: 3306, username: 'user', database: 'db' },
    };
    expect(validateProfile({ ...valid, target: { ...valid.target, host: '' } })).toBeNull();
    expect(validateProfile({ ...valid, target: { ...valid.target, port: 0 } })).toBeNull();
    expect(validateProfile({ ...valid, target: { ...valid.target, username: '' } })).toBeNull();
    expect(validateProfile({ ...valid, target: { ...valid.target, database: '' } })).toBeNull();
  });

  test('validateProfile handles SSL flag', () => {
    const valid = {
      name: 'Test',
      source: { host: 'localhost', port: 3306, username: 'user', database: 'db', ssl: true },
      target: { host: 'localhost', port: 3306, username: 'user', database: 'db', ssl: true },
    };
    const result = validateProfile(valid);
    expect(result.sourceSsl).toBe(1);
    expect(result.targetSsl).toBe(1);
  });

  test('validateProfile returns valid profile object', () => {
    const input = {
      name: 'Production Migration',
      source: { host: 'source.db.com', port: 3306, username: 'app_user', database: 'production' },
      target: { host: 'target.db.com', port: 3307, username: 'migrate_user', database: 'prod_backup' },
    };
    const result = validateProfile(input);
    expect(result).not.toBeNull();
    expect(result.name).toBe('Production Migration');
    expect(result.sourceHost).toBe('source.db.com');
    expect(result.sourcePort).toBe(3306);
    expect(result.targetPort).toBe(3307);
  });
});

describe('Validation - Schedule Validation', () => {
  test('validateSchedule requires all fields', () => {
    expect(validateSchedule({})).toBeNull();
  });

  test('validateSchedule requires schedule name', () => {
    const valid = {
      name: 'Daily Backup',
      profileId: 1,
      cronExpression: '0 2 * * *',
      retentionDays: 30,
    };
    expect(validateSchedule({ ...valid, name: '' })).toBeNull();
    expect(validateSchedule({ ...valid, name: '   ' })).toBeNull();
  });

  test('validateSchedule rejects name > 120 chars', () => {
    const valid = {
      name: 'x'.repeat(121),
      profileId: 1,
      cronExpression: '0 2 * * *',
      retentionDays: 30,
    };
    expect(validateSchedule(valid)).toBeNull();
  });

  test('validateSchedule validates profile ID', () => {
    const valid = {
      name: 'Daily Backup',
      profileId: 1,
      cronExpression: '0 2 * * *',
      retentionDays: 30,
    };
    expect(validateSchedule({ ...valid, profileId: 0 })).toBeNull();
    expect(validateSchedule({ ...valid, profileId: -1 })).toBeNull();
    expect(validateSchedule({ ...valid, profileId: 'abc' })).toBeNull();
  });

  test('validateSchedule validates cron expression', () => {
    const valid = {
      name: 'Daily Backup',
      profileId: 1,
      cronExpression: '0 2 * * *',
      retentionDays: 30,
    };
    expect(validateSchedule({ ...valid, cronExpression: 'invalid' })).toBeNull();
    expect(validateSchedule({ ...valid, cronExpression: '' })).toBeNull();
  });

  test('validateSchedule accepts valid cron expressions', () => {
    const testCases = [
      '0 2 * * *', // Every day at 2 AM
      '0 */6 * * *', // Every 6 hours
      '0 3 * * 0', // Every Sunday at 3 AM
      '*/15 * * * *', // Every 15 minutes
    ];
    const base = {
      name: 'Test',
      profileId: 1,
      retentionDays: 30,
    };
    testCases.forEach(expr => {
      const result = validateSchedule({ ...base, cronExpression: expr });
      expect(result).not.toBeNull();
      expect(result.cronExpression).toBe(expr);
    });
  });

  test('validateSchedule validates retention days', () => {
    const valid = {
      name: 'Daily Backup',
      profileId: 1,
      cronExpression: '0 2 * * *',
      retentionDays: 30,
    };
    expect(validateSchedule({ ...valid, retentionDays: 0 })).toBeNull();
    expect(validateSchedule({ ...valid, retentionDays: -1 })).toBeNull();
    expect(validateSchedule({ ...valid, retentionDays: 3651 })).toBeNull(); // > 10 years
    expect(validateSchedule({ ...valid, retentionDays: 'abc' })).toBeNull();
  });

  test('validateSchedule accepts valid retention days', () => {
    const valid = {
      name: 'Daily Backup',
      profileId: 1,
      cronExpression: '0 2 * * *',
    };
    expect(validateSchedule({ ...valid, retentionDays: 1 }).retentionDays).toBe(1);
    expect(validateSchedule({ ...valid, retentionDays: 30 }).retentionDays).toBe(30);
    expect(validateSchedule({ ...valid, retentionDays: 3650 }).retentionDays).toBe(3650);
  });

  test('validateSchedule handles enabled flag', () => {
    const valid = {
      name: 'Test',
      profileId: 1,
      cronExpression: '0 2 * * *',
      retentionDays: 30,
    };
    expect(validateSchedule({ ...valid, enabled: true }).enabled).toBe(1);
    expect(validateSchedule({ ...valid, enabled: false }).enabled).toBe(0);
    expect(validateSchedule({ ...valid, enabled: 0 }).enabled).toBe(0);
    expect(validateSchedule({ ...valid, enabled: '0' }).enabled).toBe(0);
  });

  test('validateSchedule returns valid schedule object', () => {
    const input = {
      name: 'Nightly Production Backup',
      profileId: 5,
      cronExpression: '0 2 * * *',
      retentionDays: 30,
      enabled: true,
    };
    const result = validateSchedule(input);
    expect(result).not.toBeNull();
    expect(result.name).toBe('Nightly Production Backup');
    expect(result.profileId).toBe(5);
    expect(result.cronExpression).toBe('0 2 * * *');
    expect(result.retentionDays).toBe(30);
    expect(result.enabled).toBe(1);
  });
});

describe('Validation - Backup Retention', () => {
  test('retention days boundary values', () => {
    const valid = {
      name: 'Test',
      profileId: 1,
      cronExpression: '0 2 * * *',
    };
    expect(validateSchedule({ ...valid, retentionDays: 1 })).not.toBeNull();
    expect(validateSchedule({ ...valid, retentionDays: 3650 })).not.toBeNull();
  });

  test('retention days prevents invalid ranges', () => {
    const valid = {
      name: 'Test',
      profileId: 1,
      cronExpression: '0 2 * * *',
    };
    expect(validateSchedule({ ...valid, retentionDays: 0 })).toBeNull();
    expect(validateSchedule({ ...valid, retentionDays: 3651 })).toBeNull();
    expect(validateSchedule({ ...valid, retentionDays: -100 })).toBeNull();
  });
});
