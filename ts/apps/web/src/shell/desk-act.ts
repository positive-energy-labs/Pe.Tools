import { createContext, useContext } from "react";

export const DeskAct = createContext<((focus?: string | null) => void) | null>(null);
export const useDesk = () => useContext(DeskAct);
