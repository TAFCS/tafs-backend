# Fonts

`Template_Caps_SSi.ttf` is the school's own font (Template Caps SSi, Southern
Software), supplied by the school on 29 Nov 2026 (TAFSD-627).

It is registered once, in `src/modules/documents/school-font.ts`, and every
document prints the school name at the top in it (TAFSD-623):

- fee challans (normal and Meezan), extracurricular challans
- payslips, transfer orders, admission deposit slips
- statements of entry and admit cards (the school name and the document title)
- the school-format sheets' PDFs (defaulters, Fee Heads, Deposits)

The Excel version of those sheets names the font `TemplateCapsSSK`, the build
installed on the school's computers (exam schedules do the same). A computer
without it shows Excel's default font instead.

The webapp draws the admission order and the student profile in the browser. It
fetches this file from `GET /v1/documents/school-font` (signed-in staff only)
rather than shipping it in `public/`, because it is a licensed font.

If the file is missing, each heading falls back to the bold standard font it
used before. It is a commercial font and is not on npm, so the school's licensed
copy is committed here. The Dockerfile's `COPY . .` ships it.
