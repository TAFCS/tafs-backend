# Fonts

`Template_Caps_SSi.ttf` is the school's own font (Template Caps SSi, Southern
Software), supplied by the school on 29 Nov 2026 (TAFSD-627). Statements of entry
and admit cards set the school name and the document title in it.
`src/modules/exam-documents/ExamDocumentPDF.tsx` registers the file when it is
present and falls back to Times Bold when it is not.

It is a commercial font and is not on npm, so the school's licensed copy is
committed here. The Dockerfile's `COPY . .` ships it.
