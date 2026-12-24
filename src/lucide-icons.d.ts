// The icon files src/icons.ts reaches for ship without types of their own.
declare module "*.mjs" {
  import type { LucideIcon } from "lucide-react-native";
  const icon: LucideIcon;
  export default icon;
}
