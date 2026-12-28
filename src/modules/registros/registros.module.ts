import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { AdministracionModule } from '../administracion/administracion.module';
import { CobrosModule } from '../cobros/cobros.module';
import { ContabilidadModule } from '../contabilidad/contabilidad.module';
import { PersonasModule } from '../personas/personas.module';
import { AvisosTutorService } from '../agenda/servicios/avisos-tutor.service';
import { AulasService } from './aulas.service';
import { ComprasService } from './compras.service';
import { CuentasDelCentroController } from './cuentas-del-centro.controller';
import { CuentasDeudaService } from './cuentas-deuda.service';
import { CursosService } from './cursos.service';
import { DeudasService } from './deudas.service';
import { DineroService } from './dinero.service';
import { DocumentosService } from './documentos.service';
import { EquipoService } from './equipo.service';
import { ExistenciasService } from './existencias.service';
import { FamiliasService } from './familias.service';
import { InventarioYMayorService } from './inventario-y-mayor.service';
import { AnularMatriculaController, MatriculasController } from './matriculas/matriculas.controller';
import { CambioDeGrupoService } from './matriculas/cambio-de-grupo.service';
import { MatriculasLectura } from './matriculas/matriculas.lectura';
import { MatriculasService } from './matriculas/matriculas.service';
import { PersonasParecidasService } from './personas-parecidas.service';
import { ProveedoresService } from './proveedores.service';
import { RegistroService } from './registro.service';
import { RegistrosController } from './registros.controller';
import { SinAsientoService } from './sin-asiento.service';

@Module({
  imports: [CommonModule, PersonasModule, AdministracionModule, ContabilidadModule, CobrosModule],
  controllers: [CuentasDelCentroController, RegistrosController, MatriculasController, AnularMatriculaController],
  providers: [
    // No guarda estado ni depende de la agenda: otra instancia, como en los registros genéricos.
    AvisosTutorService,
    RegistroService,
    PersonasParecidasService,
    FamiliasService,
    EquipoService,
    CursosService,
    MatriculasLectura,
    CambioDeGrupoService,
    MatriculasService,
    DineroService,
    ExistenciasService,
    ProveedoresService,
    ComprasService,
    CuentasDeudaService,
    DeudasService,
    DocumentosService,
    SinAsientoService,
    InventarioYMayorService,
    AulasService,
  ],
})
export class RegistrosModule {}
