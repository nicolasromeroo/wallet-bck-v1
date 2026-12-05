import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { NoteEntity, NoteKind } from '@prisma/client';
import { JwtGuard } from 'src/auth/guards/jwt.guard';
import { UserId } from 'src/common/request.decorators';
import { MonthsQueryDto } from 'src/cards/dto/cards.dto';
import { CreateNoteDto } from './dto/create-note.dto';
import { UpdateNoteDto } from './dto/update-note.dto';
import { NotesService } from './notes.service';

@ApiTags('notes')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('notes')
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@UserId() userId: string, @Body() dto: CreateNoteDto) {
    return this.notes.create(userId, dto);
  }

  /** Ruta anterior, se mantiene por compatibilidad. */
  @Post('create')
  @HttpCode(HttpStatus.CREATED)
  createLegacy(@UserId() userId: string, @Body() dto: CreateNoteDto) {
    return this.notes.create(userId, dto);
  }

  @Get()
  findAll(
    @UserId() userId: string,
    @Query('kind', new ParseEnumPipe(NoteKind, { optional: true }))
    kind?: NoteKind,
  ) {
    return this.notes.findAll(userId, kind);
  }

  @Get('timeline')
  @ApiOperation({
    summary:
      'Notas + hechos automáticos (cuotas, correcciones de saldo, cambios de ingreso, cierres pendientes)',
  })
  timeline(@UserId() userId: string, @Query() q: MonthsQueryDto) {
    return this.notes.timeline(userId, Math.min(q.months ?? 6, 24));
  }

  @Get('month-close/:month')
  @ApiOperation({
    summary: 'Números del mes para precargar (y congelar) el cierre',
  })
  monthClose(@UserId() userId: string, @Param('month') month: string) {
    return this.notes.monthCloseDraft(userId, month);
  }

  @Get('entity/:type/:id')
  forEntity(
    @UserId() userId: string,
    @Param('type', new ParseEnumPipe(NoteEntity)) type: NoteEntity,
    @Param('id') id: string,
  ) {
    return this.notes.forEntity(userId, type, id);
  }

  @Get(':id')
  findOne(@UserId() userId: string, @Param('id') id: string) {
    return this.notes.findOne(id, userId);
  }

  @Patch(':id')
  update(
    @UserId() userId: string,
    @Param('id') id: string,
    @Body() dto: UpdateNoteDto,
  ) {
    return this.notes.update(id, userId, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  remove(@UserId() userId: string, @Param('id') id: string) {
    return this.notes.remove(id, userId);
  }
}
