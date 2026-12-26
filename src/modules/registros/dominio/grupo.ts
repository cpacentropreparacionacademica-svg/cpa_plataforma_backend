import { HttpStatus } from '@nestjs/common';
import { comparable, Tarea } from '../registro.service';
import { Cuerpo } from './cuerpo';

const LARGO_MAXIMO = 150;
const MESES = 'Enero Febrero Marzo Abril Mayo Junio Julio Agosto Septiembre Octubre Noviembre Diciembre'.split(' ');

/** El grupo se guarda con su curso delante: las listas que solo muestran ese nombre no confunden dos cursos. */
export function nombreCompleto(curso: string, grupo: string): string {
  return `${curso.slice(0, LARGO_MAXIMO - grupo.length - 3).trim()} · ${grupo}`;
}

/** Solo el grupo, para mostrarlo junto a su curso. Los grupos anteriores no llevan el curso delante. */
export function grupoDe(curso: string, completo: string): string {
  if (completo.startsWith(`${curso} · `)) return completo.slice(curso.length + 3);
  // Un curso de nombre muy largo se guardó recortado.
  const corte = completo.indexOf(' · ');
  return completo.length === LARGO_MAXIMO && curso.startsWith(completo.slice(0, corte))
    ? completo.slice(corte + 3)
    : completo;
}

/** «Marzo 2026», y «Marzo 2026 · grupo 2» si ese ya existe. */
export async function elegirGrupo(
  { manager }: Tarea,
  cuerpo: Cuerpo,
  producto: { id: string; nombre: string },
  inicio: string,
): Promise<string> {
  const escrito = cuerpo.texto('grupo', 100);
  const filas = (await manager.query(
    `SELECT nombre_version FROM servicios_educativos.curso_version
      WHERE id_producto_educativo = $1 AND COALESCE(estado_registro, true)`,
    [producto.id],
  )) as Array<{ nombre_version: string }>;
  const base = `${MESES[Number(inicio.slice(5, 7)) - 1]} ${inicio.slice(0, 4)}`;
  const candidatos = escrito
    ? [escrito]
    : [base, ...Array.from({ length: filas.length }, (_, n) => `${base} · grupo ${n + 2}`)];
  const libres = (await manager.query(
    `SELECT c.nombre FROM unnest($1::text[]) WITH ORDINALITY AS c(nombre, orden)
      WHERE NOT EXISTS (SELECT 1 FROM unnest($2::text[]) AS u(nombre) WHERE ${comparable('u.nombre')} = ${comparable('c.nombre')})
      ORDER BY c.orden LIMIT 1`,
    [candidatos, filas.map((fila) => grupoDe(producto.nombre, fila.nombre_version))],
  )) as Array<{ nombre: string }>;
  if (libres[0]) return libres[0].nombre;
  throw cuerpo.error(
    'grupo',
    'Este curso ya tiene un grupo con ese nombre. Ponle otro.',
    'YA_EXISTE',
    HttpStatus.CONFLICT,
  );
}
