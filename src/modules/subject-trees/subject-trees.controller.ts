import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CurrentUser } from '../../decorators/current-user.decorator';
import { RequireAction } from '../../decorators/require-action.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { SubjectsService } from '../timetables/subjects.service';
import { CreateSubjectDto, UpdateSubjectDto } from '../timetables/dto/timetables.dto';
import { SubjectTreesService } from './subject-trees.service';
import {
  AddFromSisterDto,
  CopyYearDto,
  CreateNodeDto,
  CreateTreeDto,
  EndChoiceDto,
  MoveNodeDto,
  NodeSettingsDto,
  OptionGroupDto,
  SetChoiceDto,
  StudentSubjectCellDto,
  StudentSubjectsBulkDto,
  StudentSubjectsResolveGrDto,
  StudentSubjectUntickDto,
  UpdateTreeDto,
} from './subject-trees.dto';
import { StudentSubjectsService } from './student-subjects.service';

const by = (u: IJwtStaffPayload) => u?.username || String(u?.sub ?? 'system');
const ids = (v?: string) => (v ?? '').split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);

/**
 * TAFSD-736: Subjects setup (tile `school-setup.subjects`). The catalogue, the
 * segment templates and class trees for each academic year, and the electives
 * each student takes.
 */
@Controller('subject-trees')
@UseGuards(JwtStaffGuard, TileActionGuard)
export class SubjectTreesController {
  constructor(
    private readonly trees: SubjectTreesService,
    private readonly subjects: SubjectsService,
    private readonly studentSubjectsGridService: StudentSubjectsService,
  ) {}

  // ---- TAFSD-778: Student subjects grid
  /** One class's students × its electives for a year. `q` searches on the server; campus/section filters take several ids. */
  @Get('student-subjects/grid')
  @RequireAction('school-setup.subjects#view')
  async studentSubjectsGrid(
    @CurrentUser() u: IJwtStaffPayload,
    @Query('class_id', ParseIntPipe) classId: number,
    @Query('year') year?: string,
    @Query('campus_ids') campusIds?: string,
    @Query('section_ids') sectionIds?: string,
    @Query('q') q?: string,
  ) {
    return {
      success: true,
      data: await this.studentSubjectsGridService.grid({ classId, year, campusIds: ids(campusIds), sectionIds: ids(sectionIds), q }, u),
    };
  }

  @Post('student-subjects/tick')
  @RequireAction('school-setup.subjects#electives.manage')
  async tickStudentSubject(@Body() dto: StudentSubjectCellDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.studentSubjectsGridService.tick(dto.student_id, dto.node_id, by(u), u) };
  }

  @Post('student-subjects/untick')
  @RequireAction('school-setup.subjects#electives.manage')
  async untickStudentSubject(@Body() dto: StudentSubjectUntickDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.studentSubjectsGridService.untick(dto.student_id, dto.node_id, dto.remove_from_groups === true, by(u), u) };
  }

  /** TAFSD-782: tick or untick one elective for many students of one class, in one go. */
  @Post('student-subjects/bulk')
  @RequireAction('school-setup.subjects#electives.manage')
  async bulkStudentSubjects(
    @Body() dto: StudentSubjectsBulkDto,
    @CurrentUser() u: IJwtStaffPayload,
  ) {
    return {
      success: true,
      data: await this.studentSubjectsGridService.bulk(
        {
          year: dto.year,
          classId: dto.class_id,
          nodeId: dto.node_id,
          action: dto.action,
          studentCcs: dto.student_ccs,
          removeFromGroups: dto.remove_from_groups === true,
        },
        by(u),
        u,
      ),
    };
  }

  /** TAFSD-782: pasted G.R. numbers → the class's students (read only). */
  @Post('student-subjects/resolve-gr')
  @RequireAction('school-setup.subjects#electives.manage')
  async resolveStudentGr(
    @Body() dto: StudentSubjectsResolveGrDto,
    @CurrentUser() u: IJwtStaffPayload,
  ) {
    return {
      success: true,
      data: await this.studentSubjectsGridService.resolveGr(
        dto.class_id,
        dto.gr_numbers,
        u,
      ),
    };
  }

  // ---- catalogue
  @Get('catalogue')
  @RequireAction('school-setup.subjects#view')
  async catalogue(@Query('q') q?: string) {
    return { success: true, data: await this.subjects.catalogue(q) };
  }

  @Post('catalogue')
  @RequireAction('school-setup.subjects#catalogue.manage')
  async createSubject(@Body() dto: CreateSubjectDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.subjects.create({ ...dto, academic_system: undefined }, by(u)) };
  }

  @Patch('catalogue/:id')
  @RequireAction('school-setup.subjects#catalogue.manage')
  async updateSubject(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateSubjectDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.subjects.update(id, { ...dto, academic_system: undefined }, by(u)) };
  }

  @Delete('catalogue/:id')
  @RequireAction('school-setup.subjects#catalogue.manage')
  async removeSubject(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.subjects.remove(id, by(u)) };
  }

  // ---- trees
  @Get()
  @RequireAction('school-setup.subjects#view')
  async overview(@Query('year') year?: string) {
    return { success: true, data: await this.trees.overview(year) };
  }

  @Post()
  @RequireAction('school-setup.subjects#trees.manage')
  async create(@Body() dto: CreateTreeDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.createTree(dto, by(u)) };
  }

  @Post('copy-year')
  @RequireAction('school-setup.subjects#trees.manage')
  async copyYear(@Body() dto: CopyYearDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.copyYear(dto, by(u)) };
  }

  /** What one student studies on a date (default today). */
  @Get('students/:cc')
  @RequireAction('school-setup.subjects#view')
  async studentSubjects(@Param('cc', ParseIntPipe) cc: number, @CurrentUser() u: IJwtStaffPayload, @Query('on') on?: string) {
    return { success: true, data: await this.trees.studentSubjects(cc, on, u) };
  }

  @Post('choices')
  @RequireAction('school-setup.subjects#electives.manage')
  async setChoice(@Body() dto: SetChoiceDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.setChoice(dto, by(u), u) };
  }

  @Post('choices/:id/end')
  @RequireAction('school-setup.subjects#electives.manage')
  async endChoice(@Param('id', ParseIntPipe) id: number, @Body() dto: EndChoiceDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.endChoice(id, dto.ends_on, by(u), u) };
  }

  @Delete('choices/:id')
  @RequireAction('school-setup.subjects#electives.manage')
  async deleteChoice(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.deleteChoice(id, by(u), u) };
  }

  @Patch('nodes/:id')
  @RequireAction('school-setup.subjects#trees.manage')
  async updateNode(@Param('id', ParseIntPipe) id: number, @Body() dto: NodeSettingsDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.updateNode(id, dto, by(u)) };
  }

  @Post('nodes/:id/reset/:field')
  @RequireAction('school-setup.subjects#trees.manage')
  async resetField(@Param('id', ParseIntPipe) id: number, @Param('field') field: string, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.resetField(id, field, by(u)) };
  }

  @Post('nodes/:id/restore')
  @RequireAction('school-setup.subjects#trees.manage')
  async restoreNode(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.restoreNode(id, by(u)) };
  }

  /** TAFSD-769: exams that use this node (and what is under it), before removing it. ?also= as for remove. */
  @Get('nodes/:id/exam-usage')
  @RequireAction('school-setup.subjects#view')
  async nodeExamUsage(@Param('id', ParseIntPipe) id: number, @Query('also') also?: string) {
    const alsoIds = also ? also.split(',').map((x) => Number(x.trim())).filter((x) => Number.isInteger(x) && x > 0) : undefined;
    return { success: true, data: await this.trees.examUsageForNode(id, alsoIds) };
  }

  /** TAFSD-769: exams built on this tree, before deleting it. */
  @Get(':id/exam-usage')
  @RequireAction('school-setup.subjects#view')
  async treeExamUsage(@Param('id', ParseIntPipe) id: number) {
    return { success: true, data: await this.trees.examUsageForTree(id) };
  }

  @Delete('nodes/:id')
  @RequireAction('school-setup.subjects#trees.manage')
  async removeNode(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload, @Query('also') also?: string) {
    // ?also=12,13 — the other classes that lose it too (an empty value means only this class).
    const alsoIds = also === undefined ? undefined : also.split(',').map((x) => Number(x.trim())).filter((x) => Number.isInteger(x) && x > 0);
    return { success: true, data: await this.trees.removeNode(id, by(u), alsoIds) };
  }

  @Post('nodes/:id/move')
  @RequireAction('school-setup.subjects#trees.manage')
  async moveNode(@Param('id', ParseIntPipe) id: number, @Body() dto: MoveNodeDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.moveNode(id, dto, by(u)) };
  }

  @Patch('groups/:id')
  @RequireAction('school-setup.subjects#trees.manage')
  async updateGroup(@Param('id', ParseIntPipe) id: number, @Body() dto: OptionGroupDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.updateGroup(id, dto, by(u)) };
  }

  @Delete('groups/:id')
  @RequireAction('school-setup.subjects#trees.manage')
  async removeGroup(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.removeGroup(id, by(u)) };
  }

  @Get(':id')
  @RequireAction('school-setup.subjects#view')
  async get(@Param('id', ParseIntPipe) id: number) {
    return { success: true, data: await this.trees.getTree(id) };
  }

  @Patch(':id')
  @RequireAction('school-setup.subjects#trees.manage')
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateTreeDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.updateTree(id, dto, by(u)) };
  }

  @Delete(':id')
  @RequireAction('school-setup.subjects#trees.manage')
  async remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.deleteTree(id, by(u)) };
  }

  @Post(':id/nodes')
  @RequireAction('school-setup.subjects#trees.manage')
  async addNode(@Param('id', ParseIntPipe) id: number, @Body() dto: CreateNodeDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.addNode(id, dto, by(u)) };
  }

  /** TAFSD-783: what each other class of the segment has that this one doesn't. */
  @Get(':id/missing-from-sisters')
  @RequireAction('school-setup.subjects#trees.manage')
  async missingFromSisters(@Param('id', ParseIntPipe) id: number) {
    return { success: true, data: await this.trees.missingFromSisters(id) };
  }

  /** TAFSD-783: adds the chosen subjects and papers of another class of the segment to this class only. */
  @Post(':id/add-from-sister')
  @RequireAction('school-setup.subjects#trees.manage')
  async addFromSister(@Param('id', ParseIntPipe) id: number, @Body() dto: AddFromSisterDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.addFromSister(id, dto, by(u)) };
  }

  @Post(':id/groups')
  @RequireAction('school-setup.subjects#trees.manage')
  async addGroup(@Param('id', ParseIntPipe) id: number, @Body() dto: OptionGroupDto, @CurrentUser() u: IJwtStaffPayload) {
    return { success: true, data: await this.trees.addGroup(id, dto, by(u)) };
  }

  /** A class tree's electives and its students' choices. */
  @Get(':id/electives')
  @RequireAction('school-setup.subjects#view')
  async electives(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: IJwtStaffPayload,
    @Query('campus_ids') campusIds?: string,
    @Query('q') q?: string,
    @Query('on') on?: string,
  ) {
    const campuses = (campusIds ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
    return { success: true, data: await this.trees.classElectives(id, { campusIds: campuses, q, on, user }) };
  }
}
