/** What a record from the engine may hold before this browser has checked it. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
