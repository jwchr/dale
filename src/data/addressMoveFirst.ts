// The app reads its saved trips as its files load, so this one waits for them first. main.tsx imports it before anything else.
import { start } from './addressMove';
await start();
