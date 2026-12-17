import { serve } from './personal-transport.js';
import { PersonalService } from './personal-service.js';

await serve(new PersonalService());
