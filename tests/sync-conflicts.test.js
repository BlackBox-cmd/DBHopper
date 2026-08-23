/**
 * Sync Conflict Detection Tests
 * Unit tests for conflict detection and strategy analysis.
 */

import { describe, test, expect } from '@jest/globals';
import {
  detectTableConflicts,
  detectAllConflicts,
  analyzeConflictStrategy,
  generateConflictReport
} from '../src/services/syncConflictDetector.js';

describe('Conflict Strategy Analysis', () => {
  test('should analyze source_wins strategy - no conflicts', () => {
    const conflictData = {
      table: 'users',
      hasConflicts: false,
      rowCountDiff: 0,
      sourceRowCount: 100,
      targetRowCount: 100,
      sampleMismatches: 0,
      status: 'matched'
    };

    const action = analyzeConflictStrategy(conflictData, 'source_wins');

    expect(action.shouldSync).toBe(true);
    expect(action.riskLevel).toBe('low');
    expect(action.reason).toContain('synchronized');
  });

  test('should analyze source_wins strategy - with conflicts', () => {
    const conflictData = {
      table: 'products',
      hasConflicts: true,
      rowCountDiff: 50,
      sourceRowCount: 150,
      targetRowCount: 100,
      sampleMismatches: 5,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'source_wins');

    expect(action.shouldSync).toBe(true);
    expect(action.riskLevel).toBe('medium');
    expect(action.reason).toContain('50');
  });

  test('should analyze source_wins strategy - high row count diff', () => {
    const conflictData = {
      table: 'logs',
      hasConflicts: true,
      rowCountDiff: 5000,
      sourceRowCount: 10000,
      targetRowCount: 5000,
      sampleMismatches: 100,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'source_wins');

    expect(action.shouldSync).toBe(true);
    expect(action.riskLevel).toBe('high');
    expect(action.reason).toContain('5000');
  });

  test('should analyze target_wins strategy - target has extra rows', () => {
    const conflictData = {
      table: 'orders',
      hasConflicts: true,
      rowCountDiff: -50,
      sourceRowCount: 100,
      targetRowCount: 150,
      sampleMismatches: 10,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'target_wins');

    expect(action.shouldSync).toBe(false);
    expect(action.riskLevel).toBe('medium');
    expect(action.reason).toContain('extra rows');
  });

  test('should analyze target_wins strategy - source has extra rows', () => {
    const conflictData = {
      table: 'customers',
      hasConflicts: true,
      rowCountDiff: 30,
      sourceRowCount: 130,
      targetRowCount: 100,
      sampleMismatches: 0,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'target_wins');

    expect(action.shouldSync).toBe(true);
    expect(action.riskLevel).toBe('low');
    expect(action.reason).toContain('extra data');
  });

  test('should analyze skip strategy - with conflicts', () => {
    const conflictData = {
      table: 'transactions',
      hasConflicts: true,
      rowCountDiff: 10,
      sourceRowCount: 110,
      targetRowCount: 100,
      sampleMismatches: 5,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'skip');

    expect(action.shouldSync).toBe(false);
    expect(action.riskLevel).toBe('high');
    expect(action.reason).toContain('Conflicts detected');
  });

  test('should analyze skip strategy - no conflicts', () => {
    const conflictData = {
      table: 'settings',
      hasConflicts: false,
      rowCountDiff: 0,
      sourceRowCount: 5,
      targetRowCount: 5,
      sampleMismatches: 0,
      status: 'matched'
    };

    const action = analyzeConflictStrategy(conflictData, 'skip');

    expect(action.shouldSync).toBe(true);
    expect(action.riskLevel).toMatch(/low|info/);
  });

  test('should handle error status', () => {
    const conflictData = {
      table: 'corrupted',
      hasConflicts: true,
      error: 'Connection timeout',
      status: 'error'
    };

    const action = analyzeConflictStrategy(conflictData, 'source_wins');

    expect(action.shouldSync).toBe(false);
    expect(action.riskLevel).toBe('critical');
    expect(action.reason).toContain('Cannot sync');
  });

  test('should handle unknown strategy gracefully', () => {
    const conflictData = {
      table: 'test',
      hasConflicts: true,
      rowCountDiff: 10,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'unknown_strategy');

    expect(action.shouldSync).toBe(false);
    expect(action.riskLevel).toBe('critical');
    expect(action.reason).toMatch(/Unknown|unknown/);
  });
});

describe('Conflict Report Generation', () => {
  test('should generate markdown conflict report', () => {
    const summary = {
      conflicts: [
        {
          table: 'users',
          hasConflicts: false,
          sourceRowCount: 100,
          targetRowCount: 100,
          rowCountDiff: 0,
          sampleMismatches: 0,
          status: 'matched'
        },
        {
          table: 'products',
          hasConflicts: true,
          sourceRowCount: 150,
          targetRowCount: 100,
          rowCountDiff: 50,
          sampleMismatches: 5,
          status: 'diverged'
        }
      ],
      totalTables: 2,
      tablesMatched: 1,
      tablesConflicted: 1,
      summary: '1/2 tables matched, 1 diverged'
    };

    const report = generateConflictReport(summary, 'source_wins');

    expect(report).toContain('# Sync Conflict Analysis');
    expect(report).toContain('source_wins');
    expect(report).toContain('users');
    expect(report).toContain('products');
    expect(report).toContain('## Table-by-Table Analysis');
    expect(report).toContain('SYNC');
    expect(report).toContain('✓');
  });

  test('should generate report with all strategies', () => {
    const summary = {
      conflicts: [
        {
          table: 'test',
          hasConflicts: true,
          sourceRowCount: 50,
          targetRowCount: 40,
          rowCountDiff: 10,
          sampleMismatches: 2,
          status: 'diverged'
        }
      ],
      totalTables: 1,
      tablesMatched: 0,
      tablesConflicted: 1,
      summary: '0/1 tables matched, 1 diverged'
    };

    const strategies = ['source_wins', 'target_wins', 'skip'];

    for (const strategy of strategies) {
      const report = generateConflictReport(summary, strategy);
      expect(report).toContain(strategy);
      expect(report).toContain('test');
      expect(report).toContain('10');
    }
  });

  test('should handle multiple conflicted tables in report', () => {
    const summary = {
      conflicts: [
        {
          table: 'table1',
          hasConflicts: true,
          sourceRowCount: 100,
          targetRowCount: 90,
          rowCountDiff: 10,
          sampleMismatches: 2,
          status: 'diverged'
        },
        {
          table: 'table2',
          hasConflicts: true,
          sourceRowCount: 50,
          targetRowCount: 55,
          rowCountDiff: -5,
          sampleMismatches: 1,
          status: 'diverged'
        },
        {
          table: 'table3',
          hasConflicts: false,
          sourceRowCount: 200,
          targetRowCount: 200,
          rowCountDiff: 0,
          sampleMismatches: 0,
          status: 'matched'
        }
      ],
      totalTables: 3,
      tablesMatched: 1,
      tablesConflicted: 2,
      summary: '1/3 tables matched, 2 diverged'
    };

    const report = generateConflictReport(summary, 'source_wins');

    expect(report).toContain('table1');
    expect(report).toContain('table2');
    expect(report).toContain('table3');
    expect(report).toContain('### table1');
    expect(report).toContain('### table2');
    expect(report).toContain('### table3');
  });

  test('should include row count differences in report', () => {
    const summary = {
      conflicts: [
        {
          table: 'test_diff',
          hasConflicts: true,
          sourceRowCount: 500,
          targetRowCount: 300,
          rowCountDiff: 200,
          sampleMismatches: 15,
          status: 'diverged'
        }
      ],
      totalTables: 1,
      tablesMatched: 0,
      tablesConflicted: 1,
      summary: '0/1 tables matched, 1 diverged'
    };

    const report = generateConflictReport(summary, 'source_wins');

    expect(report).toContain('500'); // Source rows
    expect(report).toContain('300'); // Target rows
    expect(report).toContain('200'); // Difference
    expect(report).toContain('15');  // Mismatches
  });
});

describe('Conflict Detection Edge Cases', () => {
  test('should handle zero row count in both databases', () => {
    const conflictData = {
      table: 'empty_table',
      hasConflicts: false,
      sourceRowCount: 0,
      targetRowCount: 0,
      rowCountDiff: 0,
      sampleMismatches: 0,
      status: 'matched'
    };

    const action = analyzeConflictStrategy(conflictData, 'source_wins');

    expect(action.shouldSync).toBe(true);
    expect(action.riskLevel).toBe('low');
  });

  test('should handle very large row count differences', () => {
    const conflictData = {
      table: 'large_table',
      hasConflicts: true,
      sourceRowCount: 10000000,
      targetRowCount: 5000000,
      rowCountDiff: 5000000,
      sampleMismatches: 1000,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'source_wins');

    expect(action.shouldSync).toBe(true);
    expect(action.riskLevel).toBe('high');
    expect(action.reason).toContain('5000000');
  });

  test('should handle table with source empty, target populated', () => {
    const conflictData = {
      table: 'source_empty',
      hasConflicts: true,
      sourceRowCount: 0,
      targetRowCount: 100,
      rowCountDiff: -100,
      sampleMismatches: 0,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'source_wins');

    expect(action.shouldSync).toBe(true);
    expect(action.reason).toContain('100');
  });

  test('should handle target_wins with source empty', () => {
    const conflictData = {
      table: 'source_empty_tw',
      hasConflicts: true,
      sourceRowCount: 0,
      targetRowCount: 100,
      rowCountDiff: -100,
      sampleMismatches: 0,
      status: 'diverged'
    };

    const action = analyzeConflictStrategy(conflictData, 'target_wins');

    expect(action.shouldSync).toBe(false);
    expect(action.riskLevel).toBe('medium');
  });

  test('should handle all three strategies on same conflict', () => {
    const conflictData = {
      table: 'multi_strategy',
      hasConflicts: true,
      sourceRowCount: 100,
      targetRowCount: 80,
      rowCountDiff: 20,
      sampleMismatches: 3,
      status: 'diverged'
    };

    const sw = analyzeConflictStrategy(conflictData, 'source_wins');
    const tw = analyzeConflictStrategy(conflictData, 'target_wins');
    const skip = analyzeConflictStrategy(conflictData, 'skip');

    expect(sw.shouldSync).toBe(true);
    expect(tw.shouldSync).toBe(true);
    expect(skip.shouldSync).toBe(false);
  });
});
