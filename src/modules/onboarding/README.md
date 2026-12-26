# onboarding

Avance de cada usuario en los tutoriales de la plataforma (`seguridad.tutorial_progreso`). El catálogo de tutoriales vive en el frontend.

- `GET /api/onboarding/tutoriales/progreso`
- `PUT /api/onboarding/tutoriales/progreso/:tutorialId`
- `DELETE /api/onboarding/tutoriales/progreso/:tutorialId` y `DELETE /api/onboarding/tutoriales/progreso`

Solo requiere sesión. El usuario sale de la sesión y nunca se acepta por parámetro. Tope: 200 tutoriales por persona.
