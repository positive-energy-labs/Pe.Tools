import { buildWindowsGuardian } from "../src/native-guardian.ts";

export function browserGuardianPlugin(directory: string) {
  return {
    name: "stage-native-browser-guardian",
    async closeBundle() {
      await buildWindowsGuardian(directory);
    },
  };
}
