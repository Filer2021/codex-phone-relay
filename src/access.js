const profiles = {
  ':read-only': { label: 'Read only', mode: 'read-only', approvalPolicy: 'on-request' },
  ':workspace': { label: 'Ask for approval', mode: 'workspace-write', approvalPolicy: 'on-request' },
  ':danger-full-access': { label: 'Full access', mode: 'danger-full-access', approvalPolicy: 'never' },
};

function accessLabel(id) {
  return id && (Object.hasOwn(profiles, id) ? profiles[id].label : id);
}

function allowedAccess(catalog, requirements) {
  return catalog.filter(profile => {
    if (!profile.allowed) return false;
    const preset = Object.hasOwn(profiles, profile.id) ? profiles[profile.id] : null;
    if (!preset) return true;
    return (requirements?.allowedSandboxModes?.includes(preset.mode) ?? true) &&
      (requirements?.allowedApprovalPolicies?.includes(preset.approvalPolicy) ?? true) &&
      (requirements?.allowedApprovalsReviewers?.includes('user') ?? true);
  }).map(profile => ({
    id: profile.id, label: accessLabel(profile.id), description: profile.description,
  }));
}

function requestedAccess(id) {
  const preset = Object.hasOwn(profiles, id) ? profiles[id] : null;
  return {
    permissions: id,
    ...(preset ? { approvalPolicy: preset.approvalPolicy, approvalsReviewer: 'user' } : {}),
  };
}

function configuredAccess(config, requirements) {
  if (config.sandbox_mode) return Object.keys(profiles).find(id => profiles[id].mode === config.sandbox_mode) ?? null;
  return requirements?.defaultPermissions ?? config.default_permissions ?? null;
}

module.exports = { allowedAccess, requestedAccess, configuredAccess, accessLabel };
