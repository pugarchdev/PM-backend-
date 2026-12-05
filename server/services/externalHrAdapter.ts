export interface EmployeeProfileDTO {
  fullName: string;
  profilePhotoUrl: string | null;
  employeeId: string;
  officialEmail: string;
  contactNumber: string;
  address: string;
  department: string;
  designation: string;
  reportingManager: string;
  dateOfJoining: string;
  employmentType: string;
  employmentStatus: string;
  officeLocation: string;
  isMockData: boolean;
  lastSyncedAt: string;
}

export interface ExternalUserRef {
  id: string;
  name?: string | null;
  email: string;
  department?: string | null;
  avatarUrl?: string | null;
  phone?: string | null;
  role?: string | null;
}

function deriveMockEmployeeId(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) % 9000;
  }
  const num = 100 + (Math.abs(hash) % 900);
  return `EMP-${String(num).padStart(4, '0')}`;
}

/**
 * Fetches the employee's HR profile from the external HR provider.
 */
export async function fetchExternalEmployeeProfile(
  user: ExternalUserRef
): Promise<EmployeeProfileDTO> {
  // TODO: Replace mock with external HR API HTTP call
  const employeeId = deriveMockEmployeeId(user.id);
  const fullName = (user.name && user.name.trim()) || user.email.split('@')[0] || 'Employee';

  return {
    fullName,
    profilePhotoUrl: user.avatarUrl || null,
    employeeId,
    officialEmail: user.email,
    contactNumber: user.phone || 'Not Configured',
    address: 'Not Configured',
    department: user.department || 'Operations',
    designation: user.role || 'Staff Member',
    reportingManager: 'Reporting Lead',
    dateOfJoining: '2025-04-01',
    employmentType: 'Full-Time',
    employmentStatus: 'Active',
    officeLocation: 'Head Office',
    isMockData: true,
    lastSyncedAt: new Date().toISOString(),
  };
}
