import { icons } from "lucide-react";
import { ROUTE_DIRECTORY } from "@pe/host-contracts/agent";

export const TOOLS = ROUTE_DIRECTORY.filter((route) => route.directory).map((route) => ({
  ...route,
  to: route.path,
  icon: icons[route.iconKey as keyof typeof icons],
}));
