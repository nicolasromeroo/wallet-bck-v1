import { PartialType } from '@nestjs/swagger';
import { CreateNoteDto } from './create-note.dto';

/** Edición parcial: cualquier campo de la nota. `null` borra el valor (vínculo, recordatorio…). */
export class UpdateNoteDto extends PartialType(CreateNoteDto) {}
