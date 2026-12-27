-- Una clase de curso cancelada no pasa directo a «Dictada».
--
-- Quien tenía la pantalla abierta desde antes de la cancelación podía guardarla como dictada y volvía a
-- quedar por pagar al tutor. Si de verdad se dio, primero se vuelve a programar.
-- No cambia ninguna clase existente. Se puede ejecutar varias veces.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_cancelada_no_revive()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_curso_cancelada',
    MESSAGE = 'Esta clase se canceló. Si se dio, vuelve a programarla primero.';
END $fn$;
CREATE OR REPLACE TRIGGER trg_cancelada_no_revive BEFORE UPDATE OF estado ON servicios_educativos.clase_curso
  FOR EACH ROW WHEN (OLD.estado = 'Cancelada' AND NEW.estado = 'Dictada')
  EXECUTE FUNCTION servicios_educativos.fn_cancelada_no_revive();
