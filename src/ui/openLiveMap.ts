import { createContext } from 'react';
/** Opens the map of every bus, from any screen; nothing where Dale's server cannot be asked. */
export const OpenLiveMap = createContext<(() => void) | undefined>(undefined);
