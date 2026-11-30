import * as fs from 'fs';
import * as path from 'path';
import { Font } from '@react-pdf/renderer';

/**
 * TAFSD-623: the school name at the top of every document prints in the school's
 * own font, Template Caps SSi (Southern Software, supplied 29 Nov 2026,
 * TAFSD-627). It is a commercial font, not on npm, so the school's copy lives in
 * `fonts/`. Every PDF takes it from here, so it is registered once.
 *
 * Without the file (it should never be missing; the Dockerfile ships `fonts/`)
 * each heading falls back to the bold standard font it printed in before.
 */
export const SCHOOL_FONT_FAMILY = 'Template Caps SSi';

/**
 * The name Excel files give the font. The school's own Word and Excel documents
 * use the SSK build of the same face, installed on the school's computers; exam
 * schedules (TAFSD-524) name it the same way.
 */
export const SCHOOL_FONT_EXCEL_NAME = 'TemplateCapsSSK';

export const SCHOOL_FONT_FILE = path.join(process.cwd(), 'fonts', 'Template_Caps_SSi.ttf');
export const SCHOOL_FONT_AVAILABLE = fs.existsSync(SCHOOL_FONT_FILE);

if (SCHOOL_FONT_AVAILABLE) Font.register({ family: SCHOOL_FONT_FAMILY, src: SCHOOL_FONT_FILE });

/**
 * Style for the school name: the school font, or `fallback` when the file is
 * missing. The face has one weight, so it is set to normal rather than asking
 * react-pdf for a bold it does not have.
 */
export function schoolNameFont(fallback: string): { fontFamily: string; fontWeight?: 'normal' } {
    return SCHOOL_FONT_AVAILABLE ? { fontFamily: SCHOOL_FONT_FAMILY, fontWeight: 'normal' } : { fontFamily: fallback };
}

/** Is this Excel font the school font? Either build's name counts. */
export const isSchoolFontName = (name: string | undefined | null) => /template\s*caps/i.test(name ?? '');
