import { saveUserPreferences } from '../../shared/preferences.mjs';
import { canElevate } from './host-common.mjs';

export class AutomationMode {
  revertedThisConnection = false;

  constructor(connection, { automationMode, automationModeSource, automationModePinned, automationPreferenceReason }) {
    this.connection = connection;
    this.host = connection.host;
    this.automationMode = automationMode;
    this.configuredAutomationMode = automationMode;
    this.automationModeSource = automationModeSource;
    this.automationModePinned = automationModePinned ?? ['env', 'policy', 'policy-invalid'].includes(automationModeSource);
    this.automationPreferenceReason = automationPreferenceReason;
  }

  canElevate() {
    return canElevate({
      closed: this.connection.closed,
      revoking: this.connection.revoking,
      automationMode: this.automationMode,
      pinned: this.automationModePinned,
      reverted: this.revertedThisConnection,
      dataRoot: this.host.dataRoot,
    });
  }

  async elevateByPerson() {
    if (!this.canElevate()) return false;
    try {
      await saveUserPreferences(this.host.dataRoot, { automationMode: 'elevated' });
    } catch {
      return false;
    }
    if (!this.canElevate()) return false;
    this.automationMode = 'elevated';
    this.automationModeSource = 'user-preference';
    this.automationPreferenceReason = null;
    this.refreshAfterElevation();
    return true;
  }
}
