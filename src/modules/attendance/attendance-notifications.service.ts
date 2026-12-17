import { Injectable, NotFoundException } from '@nestjs/common';
import { student_status } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { dayAfter, departureFor } from '../../common/student-departure';
import { DEPARTURE_STATUSES } from '../../constants/student-return-mode.constant';

@Injectable()
export class AttendanceNotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  async getForFamily(familyId: number, cursor?: number) {
    // TAFSD-758: nothing for a departed child dated after its leaving date.
    // scan_time is stored as Karachi wall-clock time, so it compares with the date as is.
    const children = await this.prisma.students.findMany({
      where: {
        family_id: familyId,
        status: { in: DEPARTURE_STATUSES as student_status[] },
      },
      select: { cc: true },
    });
    const departures = await departureFor(
      this.prisma,
      children.map((c) => c.cc),
    );
    const afterLeaving = [...departures.entries()]
      .filter(([, d]) => d?.left_on)
      .map(([cc, d]) => ({
        student_cc: cc,
        scan_time: { gte: dayAfter(d!.left_on!) },
      }));

    return this.prisma.attendance_notifications.findMany({
      where: {
        family_id: familyId,
        ...(cursor ? { id: { lt: cursor } } : {}),
        ...(afterLeaving.length ? { NOT: { OR: afterLeaving } } : {}),
      },
      orderBy: { created_at: 'desc' },
      include: {
        students: { select: { full_name: true } },
      },
      take: 20,
    });
  }

  async markRead(id: number, familyId: number) {
    const notification = await this.prisma.attendance_notifications.findFirst({
      where: { id, family_id: familyId },
    });
    if (!notification) throw new NotFoundException('Notification not found');

    return this.prisma.attendance_notifications.update({
      where: { id },
      data: { read_at: new Date() },
    });
  }
}
