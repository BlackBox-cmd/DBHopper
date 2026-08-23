/**
 * Risk Assessment for Dry-Run Migrations
 * Evaluates potential risks and generates warnings for database migrations.
 */

/**
 * Assess risk level for a migration based on schema and data characteristics.
 * @param {Object} sourceMetadata - Source database metadata { charset, tableCount, rowCount, estimatedSize }
 * @param {Object} targetMetadata - Target database metadata { charset, tableCount, rowCount, estimatedSize, hasExistingData }
 * @param {Object} schemaComparison - Schema comparison results { criticalIssues, issues }
 * @returns {Object} { riskLevel, blockedReason, warnings, recommendation }
 */
export async function assessRiskLevel(sourceMetadata, targetMetadata, schemaComparison) {
  const warnings = [];
  let riskLevel = 'low';
  let blockedReason = null;

  // 1. Check for data-loss risks (columns dropped, type downgrades)
  if (schemaComparison?.criticalIssues && schemaComparison.criticalIssues.length > 0) {
    schemaComparison.criticalIssues.forEach(issue => {
      warnings.push({
        type: 'data_loss_risk',
        severity: 'critical',
        message: `Data loss risk: ${issue}`,
      });
    });
    riskLevel = 'critical';
    blockedReason = 'Data-loss scenarios detected. Manual review required.';
  }

  // 2. Check existing data in target
  if (targetMetadata?.hasExistingData && riskLevel !== 'critical') {
    warnings.push({
      type: 'target_has_data',
      severity: 'high',
      message: `Target has ${targetMetadata.rowCount || 0} rows. Migration will overwrite.`,
    });
    if (riskLevel === 'low') riskLevel = 'medium';
  }

  // 3. Check transfer size
  const estimatedSizeMB = (sourceMetadata?.estimatedSize || 0) / (1024 * 1024);
  if (estimatedSizeMB > 10000 && riskLevel !== 'critical') { // >10GB
    warnings.push({
      type: 'very_large_transfer',
      severity: 'critical',
      message: `Estimated transfer: ${(estimatedSizeMB / 1024).toFixed(2)}GB. Very high risk.`,
    });
    riskLevel = 'critical';
    blockedReason = 'Transfer exceeds 10GB. Use manual migration tools or increase timeout.';
  } else if (estimatedSizeMB > 1024 && riskLevel !== 'critical') { // >1GB
    warnings.push({
      type: 'large_transfer',
      severity: 'high',
      message: `Estimated transfer: ${(estimatedSizeMB / 1024).toFixed(2)}GB. Requires explicit confirmation.`,
    });
    if (riskLevel === 'low' || riskLevel === 'medium') riskLevel = 'high';
  } else if (estimatedSizeMB > 100 && riskLevel === 'low') {
    warnings.push({
      type: 'medium_transfer',
      severity: 'medium',
      message: `Estimated transfer: ${estimatedSizeMB.toFixed(2)}MB.`,
    });
    riskLevel = 'medium';
  }

  // 4. Check for charset/collation mismatches
  if (sourceMetadata?.charset && targetMetadata?.charset && sourceMetadata.charset !== targetMetadata.charset) {
    warnings.push({
      type: 'charset_mismatch',
      severity: 'medium',
      message: `Charset mismatch: ${sourceMetadata.charset} → ${targetMetadata.charset}. Verify compatibility.`,
    });
    if (riskLevel === 'low') riskLevel = 'medium';
  }

  // 5. Check for type downgrades
  if (schemaComparison?.issues) {
    const typeDowngrades = schemaComparison.issues.filter(i => i.type === 'type_downgrade');
    if (typeDowngrades.length > 0) {
      typeDowngrades.forEach(issue => {
        warnings.push({
          type: 'type_downgrade',
          severity: 'high',
          message: `Type downgrade detected: ${issue.message}`,
        });
      });
      if (riskLevel === 'low' || riskLevel === 'medium') riskLevel = 'high';
    }
  }

  // 6. Check for nullable conflicts
  if (schemaComparison?.issues) {
    const nullableConflicts = schemaComparison.issues.filter(i => i.type === 'nullable_conflict');
    if (nullableConflicts.length > 0) {
      nullableConflicts.forEach(issue => {
        warnings.push({
          type: 'nullable_conflict',
          severity: 'medium',
          message: `Nullable conflict: ${issue.message}`,
        });
      });
      if (riskLevel === 'low') riskLevel = 'medium';
    }
  }

  return {
    riskLevel,
    blockedReason,
    warnings,
    recommendation: getRiskRecommendation(riskLevel),
    canPromote: !blockedReason,
  };
}

/**
 * Get user-facing recommendation based on risk level.
 * @param {string} riskLevel - Risk level ('low', 'medium', 'high', 'critical')
 * @returns {string} User-facing recommendation
 */
function getRiskRecommendation(riskLevel) {
  const recommendations = {
    low: 'Safe to proceed with migration.',
    medium: 'Review warnings; proceed if confident.',
    high: 'Requires explicit confirmation. Backup target before proceeding.',
    critical: 'Cannot proceed without admin review. Manual intervention may be needed.',
  };
  return recommendations[riskLevel] || 'Unknown risk level.';
}
