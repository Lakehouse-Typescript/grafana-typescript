import { setPasswordHashRounds } from "../../src/identity/password-hasher.js";

// Loaded with `--import` by `npm test`. At the real cost, most of the suite's time would go to hashing test passwords.
setPasswordHashRounds(4);
