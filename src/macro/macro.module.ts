import { Module } from '@nestjs/common';
import { MacroService } from './macro.service';

/** Inflación (IPC) y dólar MEP históricos, para expresar el gasto en términos reales. */
@Module({
  providers: [MacroService],
  exports: [MacroService],
})
export class MacroModule {}
